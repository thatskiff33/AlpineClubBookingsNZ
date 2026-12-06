import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";

/**
 * THE CREDIT-RELEASE SWEEP'S MARKER OF "RECORDED" (#4253, `INV-ADDPAY-046`;
 * `INV-SSOT`). Once Xero holds the card payment for released credit, the sweep
 * (`credit-release-xero-payment.ts`) writes an active `XeroObjectLink` of this
 * role on the ask row, its metadata naming the booking invoice, the cents
 * recorded and the capture's intent. A leaf, so every reader of a capture's
 * links - the sweep's gap check and receipt invoice, the capture's own
 * receipt and the late-capture verdict (#4380) - reads them one way without
 * importing the sweep. Two reads ask other questions and keep their own
 * query: the sweep's done-check, by ask row, and the receipt send's "is this
 * Xero payment the sweep's", by Xero payment id.
 */
export const CREDIT_RELEASE_PAYMENT_ROLE = "CREDIT_RELEASE_PAYMENT";
export const CREDIT_RELEASE_PAYMENT_LOCAL_MODEL = "PaymentTransaction";

/**
 * One recorded part of a capture: the invoice its payment is on (null where
 * the metadata names none) and its cents (null where the metadata records no
 * figure; a reader that sizes money treats that as all of the capture).
 */
export type CreditReleasePaymentLink = { invoiceId: string | null; amountCents: number | null };

/** The sweep's active links for this capture, newest first. Reads only. */
export async function readCreditReleasePaymentLinks(
  paymentIntentId: string,
  store: Pick<Prisma.TransactionClient, "xeroObjectLink"> = prisma,
): Promise<CreditReleasePaymentLink[]> {
  const links = await store.xeroObjectLink.findMany({
    where: {
      role: CREDIT_RELEASE_PAYMENT_ROLE,
      active: true,
      metadata: { path: ["paymentIntentId"], equals: paymentIntentId },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { metadata: true },
  });
  return (links ?? []).map((link) => {
    const metadata = asRecord(link.metadata);
    const invoiceId = metadata?.invoiceId;
    const amountCents = metadata?.amountCents;
    return {
      invoiceId: typeof invoiceId === "string" && invoiceId.length > 0 ? invoiceId : null,
      amountCents: typeof amountCents === "number" && Number.isInteger(amountCents) ? amountCents : null,
    };
  });
}

/** The invoice the sweep recorded the capture on: the newest link naming one. Null without one. */
export function creditReleaseReceiptInvoiceId(links: readonly CreditReleasePaymentLink[]): string | null {
  return links.find((link) => link.invoiceId !== null)?.invoiceId ?? null;
}

/**
 * The cents of a capture the sweep's links record: each link's figure, and
 * the gross capture for a link with none (fail closed). Not capped: a reader
 * that sizes a receipt caps it at the gross capture itself.
 */
export function creditReleaseLinkedCents(links: readonly CreditReleasePaymentLink[], grossCents: number): number {
  return links.reduce((sum, link) => sum + Math.max(0, link.amountCents ?? Math.max(0, grossCents)), 0);
}
