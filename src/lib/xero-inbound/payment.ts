import { refreshFinancialYearConfig } from "@/lib/financial-year-server";
import { recordJoiningFeeInvoice, repairJoiningFeeOfInvoice } from "@/lib/joining-fee-invoice";
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { syncAgeUpTopUpInvoiceById } from "@/lib/subscription-age-up-sync";
import { recordSubscriptionInvoicePayments } from "@/lib/subscription-xero-receipts";
import { checkMembershipStatus } from "@/lib/xero-membership-sync";
import { type XeroObjectLinkInput, upsertXeroObjectLink } from "@/lib/xero-sync";
import { invoicePaymentLinkMetadataFromXero } from "@/lib/xero-payment-link-metadata";
import { buildXeroPaymentDisplayNumber } from "./amounts";
import { dedupeXeroObjectLinks, findActiveXeroObjectLinks, getDerivedInboundPaymentRole, isDeletedXeroPaymentStatus } from "./object-links";
import { writeXeroInboundAuditLogs } from "./audit";

export async function syncLinkedPaymentInvoiceMetadata(
  invoiceId: string,
  invoiceNumber: string | null,
  linkedPaymentIds: string[]
) {
  const paymentWhere = [
    {
      xeroInvoiceId: invoiceId,
    },
    ...(linkedPaymentIds.length > 0
      ? [
          {
            id: {
              in: linkedPaymentIds,
            },
          },
        ]
      : []),
  ];
  const payments = await prisma.payment.findMany({
    where: {
      OR: paymentWhere,
    },
    select: {
      id: true,
      xeroInvoiceId: true,
      xeroInvoiceNumber: true,
    },
  });
  const canApplyCanonicalPaymentLink = payments.length === 1;
  let updatedPayments = 0;

  for (const payment of payments) {
    const updates: Record<string, unknown> = {};

    if (!payment.xeroInvoiceId && canApplyCanonicalPaymentLink) {
      updates.xeroInvoiceId = invoiceId;
    }

    if (invoiceNumber && payment.xeroInvoiceNumber !== invoiceNumber) {
      updates.xeroInvoiceNumber = invoiceNumber;
    }

    if (Object.keys(updates).length > 0) {
      await prisma.payment.update({
        where: {
          id: payment.id,
        },
        data: updates,
      });
      updatedPayments += 1;
    }
  }

  return {
    matchedPayments: payments.length,
    updatedPayments,
  };
}

export async function refreshLinkedSubscriptionsForInvoice(
  invoiceId: string,
  linkedSubscriptionIds: string[],
  yearEndMonth: number,
) {
  const subscriptionWhere = [
    {
      xeroInvoiceId: invoiceId,
    },
    ...(linkedSubscriptionIds.length > 0
      ? [
          {
            id: {
              in: linkedSubscriptionIds,
            },
          },
        ]
      : []),
  ];
  const subscriptions = await prisma.memberSubscription.findMany({
    where: {
      OR: subscriptionWhere,
    },
    select: {
      id: true,
      memberId: true,
      seasonYear: true,
    },
  });

  const refreshedSubscriptions = new Set<string>();
  for (const subscription of subscriptions) {
    await checkMembershipStatus(subscription.memberId, subscription.seasonYear, { yearEndMonth });
    refreshedSubscriptions.add(`${subscription.memberId}:${subscription.seasonYear}`);
  }

  return {
    subscriptions,
    refreshedSubscriptions,
  };
}

export async function reconcileXeroPayment(paymentId: string, resolvedYearEndMonth?: number) {
  const yearEndMonth = resolvedYearEndMonth ?? await refreshFinancialYearConfig();
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(
    () => xero.accountingApi.getPayment(tenantId, paymentId),
    {
      operation: "getPayment",
      resourceType: "PAYMENT",
      workflow: "reconcileXeroPayment",
      context: `reconcileXeroPayment(${paymentId})`,
    }
  );
  const payment = response.body.payments?.[0];

  if (!payment?.paymentID) {
    throw new Error(`Xero payment ${paymentId} was not found`);
  }

  const invoiceId = payment.invoice?.invoiceID ?? null;
  const creditNoteId = payment.creditNote?.creditNoteID ?? null;
  // ALP-1394: before the links are read, so the payment is linked to the fee.
  const ofJoiningFee = invoiceId !== null && await repairJoiningFeeOfInvoice(invoiceId);
  const [existingPaymentLinks, invoiceLinks, creditNoteLinks] = await Promise.all([
    findActiveXeroObjectLinks("PAYMENT", payment.paymentID),
    invoiceId
      ? findActiveXeroObjectLinks(["INVOICE", "SUBSCRIPTION"], invoiceId)
      : Promise.resolve([]),
    creditNoteId
      ? findActiveXeroObjectLinks("CREDIT_NOTE", creditNoteId)
      : Promise.resolve([]),
  ]);

  const paymentLinks = dedupeXeroObjectLinks(
    [...existingPaymentLinks, ...invoiceLinks, ...creditNoteLinks]
      .flatMap((link) => {
        const role = getDerivedInboundPaymentRole(link);
        if (!role) {
          return [];
        }

        return [
          {
            localModel: link.localModel,
            localId: link.localId,
            xeroObjectType: "PAYMENT",
            xeroObjectId: payment.paymentID!,
            xeroObjectNumber: buildXeroPaymentDisplayNumber(payment),
            role,
            // #4531: a payment Xero reports deleted is never re-adopted.
            active: !isDeletedXeroPaymentStatus(payment.status),
            metadata: invoicePaymentLinkMetadataFromXero(payment, { invoiceId, creditNoteId }),
          },
        ] satisfies XeroObjectLinkInput[];
      })
  );

  for (const link of paymentLinks) {
    await upsertXeroObjectLink(link);
  }

  const linkedPaymentIds = invoiceLinks
    .filter((link) => link.localModel === "Payment" && link.role === "PRIMARY_INVOICE")
    .map((link) => link.localId);
  const linkedSubscriptionIds = invoiceLinks
    .filter(
      (link) =>
        link.localModel === "MemberSubscription" &&
        link.role === "SUBSCRIPTION_INVOICE"
    )
    .map((link) => link.localId);

  const { matchedPayments, updatedPayments } = invoiceId
    ? await syncLinkedPaymentInvoiceMetadata(
        invoiceId,
        payment.invoice?.invoiceNumber ?? payment.invoiceNumber ?? null,
        linkedPaymentIds
      )
    : { matchedPayments: 0, updatedPayments: 0 };
  const { refreshedSubscriptions } = invoiceId
    ? await refreshLinkedSubscriptionsForInvoice(invoiceId, linkedSubscriptionIds, yearEndMonth)
    : { refreshedSubscriptions: new Set<string>() };
  // #5190 PR 3: a payment on an age-up top-up releases the member's booking
  // now. The payment carries no invoice status, so the invoice is read, and
  // only when it is a pending top-up's.
  if (invoiceId) {
    const readInvoice = async (kind: string) => {
      const invoiceResponse = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, invoiceId), {
        operation: "getInvoice",
        resourceType: "INVOICE",
        workflow: "reconcileXeroPayment",
        context: `reconcileXeroPayment(${paymentId}) ${kind} invoice ${invoiceId}`,
      });
      return invoiceResponse.body.invoices?.[0];
    };
    // ALP-1394: a joining fee's payment, from a whole read of its invoice; one deleted is out of that read.
    if (ofJoiningFee) {
      const feeInvoice = await readInvoice("joining fee");
      if (feeInvoice) await recordJoiningFeeInvoice({ tenantId, invoice: feeInvoice, deletedPaymentIds: isDeletedXeroPaymentStatus(payment.status) ? [paymentId] : [] });
    }
    await syncAgeUpTopUpInvoiceById(invoiceId, async () => {
      const topUpInvoice = await readInvoice("top-up");
      // R07 (#4519) for a top-up, from this full read; a season charge's posts in the refresh above.
      if (topUpInvoice) await recordSubscriptionInvoicePayments({ tenantId, invoice: topUpInvoice });
      return topUpInvoice;
    });
    // This payment was itself deleted: its receipt, if any, is reversed.
    if (isDeletedXeroPaymentStatus(payment.status)) {
      await recordSubscriptionInvoicePayments({ tenantId, invoice: { invoiceID: invoiceId, payments: [] }, deletedPaymentIds: [paymentId] });
    }
  }

  await writeXeroInboundAuditLogs({
    source: "xero-inbound-payment",
    links: paymentLinks,
    metadata: {
      paymentId: payment.paymentID,
      paymentNumber: buildXeroPaymentDisplayNumber(payment),
      invoiceId,
      creditNoteId,
      matchedPayments,
      updatedPayments,
      refreshedSubscriptions: refreshedSubscriptions.size,
    },
  });

  return {
    handled: true,
    kind: "PAYMENT",
    resourceId: payment.paymentID,
    paymentNumber: buildXeroPaymentDisplayNumber(payment),
    invoiceId,
    creditNoteId,
    matchedPayments,
    updatedPayments,
    refreshedSubscriptions: refreshedSubscriptions.size,
    relatedLinksUpdated: paymentLinks.length,
  };
}
