/**
 * ALP-1198, ALP-1295 (`INV-INT-058`): "RESOLVE" ON A BOOKING CHANGE'S FAILED EXTRA
 * INVOICE, whether or not Xero answered.
 *
 * A bare mark says the change is billed, but not where, so the app would never
 * match the member's payment to the invoice. The officer says which: the
 * invoice's number, which is checked in Xero and linked to the change as a sent
 * one is, or that the change was billed another way.
 */
import "server-only";

import type { XeroSyncOperation } from "@prisma/client";

import { bookingOwnerXeroContactId } from "@/lib/bank-refund-void-answer";
import { offeredHandMadeNoteNumber } from "@/lib/bank-refund-void-follow-up-copy";
import { clubFormatValues } from "@/lib/club-format-server";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { resolveOrganiserBilling } from "@/lib/organiser-billing";
import { prisma } from "@/lib/prisma";
import { handMadeInvoiceUsedElsewhere, verifyHandMadeInvoice, type VerifiedHandMadeInvoice } from "@/lib/xero-hand-made-invoice";
import { buildXeroInvoiceUrl, stripXeroOrgShortCode } from "@/lib/xero-links";
import { claimResolvedInXeroMark, overtakenMarkRefusal, resolvePrecheckRefusal } from "@/lib/xero-operation-resolve-guards";
import { auditResolveAnswer, refusalOfResolveError, refusedAnswer, type ResolveAnswer, type ResolveAnswerInput, type ResolveAudit } from "@/lib/xero-resolve-answer";
import { askedInvoice } from "@/lib/xero-resolve-booking-invoice";
import {
  RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE,
  RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES,
  RESOLVE_INVOICE_BUSY_MESSAGE,
  RESOLVE_INVOICE_CHANGED_MESSAGE,
  RESOLVE_INVOICE_NO_REQUEST_MESSAGE,
  RESOLVE_INVOICE_ONE_ANSWER_MESSAGE,
  extraInvoiceLinkedMessage,
  extraInvoiceLinkedUnreadMessage,
  invoiceUsedElsewhereMessage,
} from "@/lib/xero-resolve-invoice-copy";
import { markSupplementaryInvoiceAttempt, type readAttemptsBeside } from "@/lib/xero-supplementary-invoice-mark";
import { findSupplementaryRetrySource, isRetriedCreate } from "@/lib/xero-supplementary-invoice-retry-source";
import { upsertXeroObjectLink } from "@/lib/xero-sync";
import { takeUpPaymentsOnInvoice } from "@/lib/xero-take-up-payments";

type ExtraRow = Parameters<typeof isRetriedCreate>[0] & Pick<XeroSyncOperation, "status" | "manuallyResolvedAt">;

/** Whether resolving this row asks where the change was billed. */
export const asksWhereExtraInvoiceIs = (row: ExtraRow): boolean =>
  row.status === "FAILED" && row.manuallyResolvedAt === null && isRetriedCreate(row);

type Input = ResolveAnswerInput<{ invoiceNumber?: string; billedAnotherWay?: true }> & { beside: Awaited<ReturnType<typeof readAttemptsBeside>> };

/** The resolve route's extra invoice half: null when the row is resolved as any other. Audited either way. */
export async function answerExtraInvoiceResolve(input: Input, audit: ResolveAudit): Promise<ResolveAnswer | null> {
  if (!asksWhereExtraInvoiceIs(input.operation)) return null;
  return auditResolveAnswer(await resolveExtraInvoice(input), input, {
    refused: "Xero operation not marked resolved: its extra invoice was refused",
    recorded: "Extra invoice resolved by hand",
    offered: { invoiceNumber: input.offered.invoiceNumber ?? null, billedAnotherWay: input.offered.billedAnotherWay ?? false },
  }, audit);
}

async function resolveExtraInvoice(input: Input): Promise<ResolveAnswer> {
  const { operation, offered } = input;
  const number = offeredHandMadeNoteNumber(offered.invoiceNumber);
  if (number === undefined && !offered.billedAnotherWay) return refusedAnswer(400, RESOLVE_INVOICE_ANSWER_REQUIRED_MESSAGES.extra);
  if (number !== undefined && offered.billedAnotherWay) return refusedAnswer(400, RESOLVE_INVOICE_ONE_ANSWER_MESSAGE);
  const precheck = await resolvePrecheckRefusal(operation);
  if (precheck) return refusedAnswer(409, precheck);
  try {
    if (number === undefined) {
      await recordAnswer(input, null);
      return { message: RESOLVE_EXTRA_INVOICE_OTHER_WAY_MESSAGE, metadata: { billedAnotherWay: true } };
    }
    const asked = askedInvoice(operation.requestPayload);
    const { bookingId, linkMetadata, billsCents, contactId } = await billedBooking(operation);
    const format = await clubFormatValues();
    const invoice = await verifyHandMadeInvoice({
      number,
      purpose: "bill this change",
      bookingId,
      bookingInvoiceId: null,
      contactIds: [asked?.contactId, contactId],
      noContact: "neither what the app sent nor whoever the change bills has a Xero contact to check it against.",
      expectedAmountCents: asked?.cents ?? billsCents,
      workflow: "resolveExtraInvoice",
      format,
    });
    await recordAnswer(input, { invoice, linkMetadata });
    const read = await takeUpPaymentsOnInvoice(invoice.invoiceId, format, { operationId: operation.id });
    return {
      message: (read ? extraInvoiceLinkedMessage : extraInvoiceLinkedUnreadMessage)(invoice.invoiceNumber),
      metadata: { invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber, amountCents: invoice.amountCents, paymentsRead: read },
    };
  } catch (error) {
    return refusalOfResolveError(error, RESOLVE_INVOICE_BUSY_MESSAGE);
  }
}

/** The mark, and with a found invoice its link, in the one transaction the extra invoice's own keys guard, and `lock(1)` too where an invoice is named (`xero-supplementary-invoice-mark.ts`). */
async function recordAnswer(
  { operation, beside, reason, resolvedById }: Input,
  found: { invoice: VerifiedHandMadeInvoice; linkMetadata: Record<string, unknown> | undefined } | null,
): Promise<void> {
  const mark = { id: operation.id, resolvedAt: new Date(), reason, resolvedById };
  const marked = await markSupplementaryInvoiceAttempt(operation, beside, {
    says: "made-by-hand",
    namesAnInvoice: found !== null,
    write: async (tx) => {
      const anchor = { localModel: operation.localModel!, localId: operation.localId! };
      if (found && (await handMadeInvoiceUsedElsewhere(tx, operation.id, found.invoice.invoiceId, anchor))) throw new ManualBookingPaymentError(invoiceUsedElsewhereMessage(found.invoice.invoiceNumber), 409);
      if (!(await claimResolvedInXeroMark(mark, tx))) return false;
      if (!found) return true;
      const { invoiceId, invoiceNumber } = found.invoice;
      const url = buildXeroInvoiceUrl(invoiceId);
      await tx.xeroSyncOperation.update({ where: { id: operation.id }, data: { xeroObjectType: "INVOICE", xeroObjectId: invoiceId, xeroObjectNumber: invoiceNumber, xeroObjectUrl: stripXeroOrgShortCode(url) } });
      await upsertXeroObjectLink({ ...anchor, xeroObjectType: "INVOICE", xeroObjectId: invoiceId, xeroObjectNumber: invoiceNumber, xeroObjectUrl: url, role: "SUPPLEMENTARY_INVOICE", metadata: found.linkMetadata }, { store: tx });
      return true;
    },
  });
  if (marked.outcome === "overtaken") throw new ManualBookingPaymentError(overtakenMarkRefusal(marked.beside, "resolve"), 409);
  if (marked.outcome === "lost") throw new ManualBookingPaymentError(RESOLVE_INVOICE_CHANGED_MESSAGE, 409);
}

/** The booking the extra invoice bills, its queued amount, whose Xero contact it bills now, and what the worker stores on the link of one billed to a group's organiser, whose payment is read by it; undefined for any other. */
async function billedBooking(operation: XeroSyncOperation): Promise<{ bookingId: string; linkMetadata: Record<string, unknown> | undefined; billsCents: number; contactId: string | null }> {
  const payload = (await findSupplementaryRetrySource(operation))?.payload;
  const booking = payload && (await prisma.booking.findUnique({ where: { id: payload.bookingId }, include: { payment: true, member: { select: { xeroContactId: true } }, organisation: { select: { name: true, xeroContactId: true } } } }));
  if (!payload || !booking) throw new ManualBookingPaymentError(RESOLVE_INVOICE_NO_REQUEST_MESSAGE, 409);
  const billing = await resolveOrganiserBilling(prisma, booking);
  const linkMetadata = billing ? { organiserBilling: true, priceDiffCents: payload.priceDiffCents, changeFeeCents: payload.changeFeeCents, combinedInvoiceId: billing.combinedInvoiceId, bookingId: booking.id } : undefined;
  const organiser = billing && (await prisma.member.findUnique({ where: { id: billing.organiserMemberId }, select: { xeroContactId: true } }));
  const contactId = billing ? (organiser?.xeroContactId ?? null) : bookingOwnerXeroContactId(booking);
  return { bookingId: booking.id, linkMetadata, billsCents: payload.priceDiffCents + payload.changeFeeCents, contactId };
}
