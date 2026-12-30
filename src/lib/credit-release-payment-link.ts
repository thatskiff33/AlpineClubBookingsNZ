import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { asRecord } from "@/lib/xero-json";

/**
 * THE CREDIT-RELEASE SWEEP'S MARKER OF "RECORDED" (#4253, `INV-ADDPAY-046`;
 * `INV-SSOT`). Once Xero holds the card payment for released credit, the sweep
 * (`credit-release-xero-payment.ts`) writes an active `XeroObjectLink` of this
 * role on the ask row, its metadata naming the booking invoice, the cents
 * recorded and the capture's intent, and (#4380) `notesRefunds: true` on every
 * link written since the late-capture verdicts began reading them. A leaf, so
 * every reader of a capture's links - the sweep's gap check and receipt invoice, the capture's own
 * receipt and the late-capture verdict (#4380) - reads them one way without
 * importing the sweep. Three reads ask other questions and keep their own
 * query: the sweep's done-check, by ask row, and, by Xero payment id, the receipt
 * send's and the booking invoice repair's "is this Xero payment the sweep's".
 */
export const CREDIT_RELEASE_PAYMENT_ROLE = "CREDIT_RELEASE_PAYMENT";
export const CREDIT_RELEASE_PAYMENT_LOCAL_MODEL = "PaymentTransaction";

/**
 * What the sweep stores on each link it writes (`INV-SSOT`: the writer
 * `satisfies` it and the reader below keys on it). `notesRefunds` (#4380) is
 * the cut-over's stamp, described on {@link CreditReleasePaymentLink}.
 */
export type CreditReleasePaymentLinkMetadata = {
  invoiceId: string;
  amountCents: number;
  paymentIntentId: string;
  notesRefunds: true;
};
const NOTES_REFUNDS_KEY: keyof CreditReleasePaymentLinkMetadata = "notesRefunds";

/**
 * One recorded part of a capture: the invoice its payment is on (null where
 * the metadata names none) and its cents (null where the metadata records no
 * figure; each reader says what a missing figure counts as).
 *
 * `notesRefunds` (#4380, THE CUT-OVER): whether the app answers a card refund
 * of this late capture with a refund note of its own. True only on a link
 * written since that began. A payment the sweep recorded before then keeps
 * what an older release gave its card refunds - nothing, so an officer may
 * have recorded them by hand, and a note now would credit them twice in a
 * later GST period. The repair tool reports those for the treasurer to check
 * (`readLateCaptureCardRefundsByHand`).
 */
export type CreditReleasePaymentLink = { invoiceId: string | null; amountCents: number | null; notesRefunds: boolean };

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
      notesRefunds: metadata?.[NOTES_REFUNDS_KEY] === true,
    };
  });
}

/** The invoice the sweep recorded the capture on: the newest link naming one. Null without one. */
export function creditReleaseReceiptInvoiceId(links: readonly CreditReleasePaymentLink[]): string | null {
  return links.find((link) => link.invoiceId !== null)?.invoiceId ?? null;
}

/**
 * The cents of a capture the sweep's links record: each link's figure, and
 * `missingFigureCents` for a link with none. Each caller fails closed its own
 * way: one keeping another writer off the capture passes the gross capture
 * (all of it is taken); one sizing a refund note passes 0 (nothing is
 * credited on a figure nobody recorded). Not capped: a reader that sizes a
 * receipt caps it at the gross capture itself.
 */
export function creditReleaseLinkedCents(links: readonly CreditReleasePaymentLink[], missingFigureCents: number): number {
  return links.reduce((sum, link) => sum + Math.max(0, link.amountCents ?? Math.max(0, missingFigureCents)), 0);
}
