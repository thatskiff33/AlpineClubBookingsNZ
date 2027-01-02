/**
 * THE CHECK OF AN INVOICE AN OFFICER GIVES BY NUMBER (`INV-SSOT-001`), shared by
 * a failed card refund's reversal (`verifyHandMadeReversalInvoice`, ALP-1102)
 * and, where Xero never answered (ALP-1198), a booking invoice
 * (`xero-resolve-booking-invoice.ts`) and an extra invoice
 * (`xero-resolve-extra-invoice.ts`). Each caller says what the
 * invoice is for, whose contact it may carry and what it must come to.
 */
import type { Prisma } from "@prisma/client";
import type { Invoice } from "xero-node";

import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { formatCents } from "@/lib/utils";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { billsAMembershipFee, namesAnotherBooking } from "@/lib/xero-booking-invoice-reference";
import {
  HAND_MADE_DOCUMENT_READ,
  handMadeDocumentNumberWhere,
  refuseHandMadeDocumentInAnotherCurrency,
  theLiveHandMadeDocument,
  wrongHandMadeAmountMessage,
  xeroReadFailureMessage,
  type HandMadeInvoicePurpose,
} from "@/lib/xero-hand-made-document";
import { xeroCalendarDateText } from "@/lib/xero-provider-dates";
import {
  HAND_MADE_INVOICE_NUMBER_MAX,
  RESOLVE_REVERSAL_NUMBER_EDGE_SPACE_MESSAGE,
  RESOLVE_REVERSAL_NUMBER_INVALID_MESSAGE,
} from "@/lib/xero-resolve-reversal-copy";

/** An invoice an officer gave by number, as Xero reported it, checked. */
export interface VerifiedHandMadeInvoice {
  invoiceId: string;
  invoiceNumber: string;
  amountCents: number;
  /** `YYYY-MM-DD`, or null when Xero sent none. */
  documentDate: string | null;
}

/**
 * Read the officer's invoice from Xero and check it. No transaction is open.
 * It must be one sales invoice, approved or paid, for exactly the expected
 * cents, in the right currency, for one of `contactIds` or the contact of the
 * booking's own invoice, which it must not itself be. Its reference may be blank
 * or a person's own words, but may not name another booking of the same member,
 * nor be the one the app gives a joining fee or a subscription.
 * Refuses with a 400/409 the officer reads.
 */
export async function verifyHandMadeInvoice(input: {
  number: string;
  purpose: HandMadeInvoicePurpose;
  /** The booking the invoice is for. */
  bookingId: string;
  /** The booking's own Xero invoice, where it has one. */
  bookingInvoiceId: string | null;
  contactIds: ReadonlyArray<string | null | undefined>;
  /** Why it cannot be checked when nobody has a contact, after "cannot be checked: ". */
  noContact: string;
  expectedAmountCents: number;
  /** Other amounts it may be for instead (ALP-1295). */
  otherAmountsCents?: readonly number[];
  workflow: string;
  format: ClubFormat;
}): Promise<VerifiedHandMadeInvoice> {
  const { number, purpose, bookingInvoiceId, workflow } = input;
  const where = handMadeDocumentNumberWhere("InvoiceNumber", number, {
    maxLength: HAND_MADE_INVOICE_NUMBER_MAX,
    invalid: RESOLVE_REVERSAL_NUMBER_INVALID_MESSAGE,
    edgeSpace: RESOLVE_REVERSAL_NUMBER_EDGE_SPACE_MESSAGE,
  });
  let invoices: Invoice[];
  let bookingInvoice: Pick<Invoice, "currencyCode"> | null = null;
  const contactIds = new Set(input.contactIds.filter(Boolean));
  try {
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const call = { resourceType: "INVOICE", workflow, ...HAND_MADE_DOCUMENT_READ } as const;
    const response = await callXeroApi(() => xero.accountingApi.getInvoices(tenantId, undefined, where), { operation: "getInvoices", context: `${workflow}(${number})`, ...call });
    invoices = response.body.invoices ?? [];
    if (bookingInvoiceId) {
      const own = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, bookingInvoiceId), { operation: "getInvoice", context: `${workflow}(${number}) invoice`, ...call });
      bookingInvoice = own.body.invoices?.[0] ?? {};
      const contactId = own.body.invoices?.[0]?.contact?.contactID;
      if (contactId) contactIds.add(contactId);
    }
  } catch (error) {
    logger.error({ err: error, invoiceNumber: number, workflow }, "Could not read an invoice an officer gave by number from Xero (ALP-1102, ALP-1198)");
    throw new ManualBookingPaymentError(xeroReadFailureMessage(error, "invoice"), 409);
  }
  const refuse = (message: string) => new ManualBookingPaymentError(message, 409);
  const asked = { number, kind: "invoice", purpose } as const;
  const { document: invoice } = theLiveHandMadeDocument(
    invoices.map((found) => ({ document: found, id: found.invoiceID, number: found.invoiceNumber, status: found.status })),
    asked,
  );
  if (String(invoice.type ?? "") !== "ACCREC") throw refuse(`Invoice ${number} is not a sales invoice in Xero, so it does not ${purpose}.`);
  if (invoice.invoiceID === bookingInvoiceId) throw refuse(`Invoice ${number} is the booking's own invoice, so it does not ${purpose}.`);
  if (contactIds.size === 0) throw refuse(`Invoice ${number} cannot be checked: ${input.noContact}`);
  if (!invoice.contact?.contactID || !contactIds.has(invoice.contact.contactID)) throw refuse(`Invoice ${number} is for a different contact in Xero than this booking, so it does not ${purpose}.`);
  const other = (await namesAnotherBooking(invoice.reference, input.bookingId)) ? "another booking" : (await billsAMembershipFee(invoice.reference)) ? "a membership fee" : null;
  if (other) throw refuse(`Invoice ${number} is for ${other}: its reference in Xero is "${invoice.reference}". So it does not ${purpose}. Check the number. If it is the right invoice, correct its reference in Xero first.`);
  await refuseHandMadeDocumentInAnotherCurrency(asked, invoice, bookingInvoice);
  const amountCents = providerAmountToCents(invoice.total);
  const allowed = new Set([input.expectedAmountCents, ...(input.otherAmountsCents ?? [])]);
  if (amountCents === null || !allowed.has(amountCents)) {
    throw refuse(wrongHandMadeAmountMessage(asked, amountCents, [...allowed].map((cents) => formatCents(cents, input.format)).join(" or "), input.format));
  }
  return { invoiceId: invoice.invoiceID!, invoiceNumber: number, amountCents, documentDate: xeroCalendarDateText(invoice.date) };
}

/**
 * Whether anything here but this operation already records the invoice: a link, a
 * job that made it, or a payment or subscription billed by it. `sameInvoice` is
 * the record an extra invoice bills, whose other attempts sent the same invoice.
 */
export async function handMadeInvoiceUsedElsewhere(tx: Prisma.TransactionClient, operationId: string, invoiceId: string, sameInvoice?: { localModel: string; localId: string }): Promise<boolean> {
  const notItself = sameInvoice ? { NOT: sameInvoice } : {};
  // An operation may name no record at all, which `NOT` alone would leave out.
  const notItsOwnRow = sameInvoice ? { OR: [{ NOT: sameInvoice }, { localModel: null }, { localId: null }] } : {};
  const used =
    (await tx.xeroObjectLink.findFirst({ where: { xeroObjectId: invoiceId, xeroObjectType: { in: ["INVOICE", "SUBSCRIPTION"] }, ...notItself }, select: { id: true } })) ??
    (await tx.xeroSyncOperation.findFirst({ where: { id: { not: operationId }, direction: "OUTBOUND", xeroObjectType: "INVOICE", xeroObjectId: invoiceId, ...notItsOwnRow }, select: { id: true } })) ??
    (await tx.payment.findFirst({ where: { xeroInvoiceId: invoiceId }, select: { id: true } })) ??
    (await tx.paymentTransaction.findFirst({ where: { xeroInvoiceId: invoiceId }, select: { id: true } })) ??
    (await tx.memberSubscription.findFirst({ where: { xeroInvoiceId: invoiceId }, select: { id: true } }));
  return used !== null;
}
