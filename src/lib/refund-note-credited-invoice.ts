import type { Prisma } from "@prisma/client";

import { findKeptLateCaptureInvoiceIdForPayment, findLateCapturePaymentIntents, readLateCaptureXeroReceipt, type LateCaptureXeroReceipt } from "@/lib/late-capture-xero-receipt";
import { prisma } from "@/lib/prisma";

/**
 * THE INVOICE A REFUND CREDIT NOTE ANSWERS (`INV-SSOT`), read by the note's own
 * run (`createXeroCreditNote`) and by an officer's answer about a voided one
 * (#6010), which must check a hand-made note against the same document.
 *
 * #3635 (`INV-PAY-110`, round-3 R5): a note for a LATE CAPTURE names that
 * capture's own receipt - its kept invoice, or its change's supplementary
 * invoice - and never `payment.xeroInvoiceId`, which for a late capture is the
 * pre-cancel invoice the cancel already cleared. Its `receipt` comes back with
 * it: anything but `recorded` raises no note, and a recorded one with no
 * invoice has not reached Xero yet, so the note waits for it.
 *
 * A note for the payment as a whole: a kept capture's own invoice first, since
 * the payment's own may be the cleared pre-cancel one. The note is unallocated
 * either way (it settles by its own refund payment), so the id records which
 * document it answers. #3924 round 7: a caller that named the invoice it
 * credits is taken at its word - a paid-another-way close of a late capture's
 * refund names that capture's receipt, which the payment-wide default could miss.
 */
export async function resolveRefundNoteCreditedInvoice(
  payment: { id: string; xeroInvoiceId: string | null },
  note: { paymentIntentId?: string | null; creditsInvoiceId?: string | null },
  store: Prisma.TransactionClient = prisma,
): Promise<{ receipt: LateCaptureXeroReceipt | null; invoiceId: string | null }> {
  const intent = note.paymentIntentId;
  if (intent && (await findLateCapturePaymentIntents([intent], store)).has(intent)) {
    const receipt = await readLateCaptureXeroReceipt(intent, store);
    return { receipt, invoiceId: receipt.kind === "recorded" ? receipt.invoiceId : null };
  }
  const invoiceId = note.creditsInvoiceId ?? (await findKeptLateCaptureInvoiceIdForPayment(payment.id, store)) ?? payment.xeroInvoiceId;
  return { receipt: null, invoiceId };
}
