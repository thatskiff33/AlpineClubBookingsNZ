/**
 * WHAT EVERY CHECK OF A DOCUMENT AN OFFICER MADE BY HAND IN XERO SHARES
 * (`INV-SSOT-001`): a refund credit note (`verifyHandMadeRefundNote`) or an
 * invoice given by its number (`verifyHandMadeInvoice`). The
 * number is searched for as typed, never trimmed or repaired, so what is
 * recorded is the text Xero was asked for (`xero-where.ts`).
 */
import type { Invoice, XeroClient } from "xero-node";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { formatCents } from "@/lib/utils";
import { callXeroApi, XeroDailyLimitError } from "@/lib/xero-api-client";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { getXeroConnectedOrganisation, normaliseXeroCurrencyCode } from "@/lib/xero-organisation";
import { VOIDED_INVOICE_RETRY_STEP } from "@/lib/xero-unanswered-exit";
import { xeroWhereEquals, XeroWhereValueError } from "@/lib/xero-where";

type HandMadeDocumentKind = "credit note" | "invoice";

/** What an officer typed, and what the document was to do, as a refusal says it. */
interface HandMadeDocumentAsked {
  number: string;
  kind: HandMadeDocumentKind;
  purpose: "record this refund" | "record this credit" | HandMadeInvoicePurpose;
}

/** What an invoice given by its number is for: a failed refund's reversal (ALP-1102), or the one a request Xero never answered made, for a booking or for a change to it (ALP-1198). */
export type HandMadeInvoicePurpose = "reverse this refund" | "match this request" | "bill this booking" | "bill this change";

const named = ({ kind, number }: HandMadeDocumentAsked) => `${kind === "invoice" ? "Invoice" : "Credit note"} ${number}`;

/** The refusal when Xero's daily call limit is spent: nothing to retry until it resets (final review, security low 1). */
const XERO_DAILY_LIMIT_MESSAGE = "Xero's daily limit has been reached; try again tomorrow.";

/** The refusal when Xero is rate-limiting this minute. */
const XERO_BUSY_MESSAGE = "Xero is busy, try again in a minute.";

/** What the officer is told when Xero could not be read: its daily limit, its per-minute limit, or unreachable. */
export function xeroReadFailureMessage(error: unknown, document: HandMadeDocumentKind): string {
  if (error instanceof XeroDailyLimitError) return XERO_DAILY_LIMIT_MESSAGE;
  if (getXeroErrorStatusCode(error) === 429) return XERO_BUSY_MESSAGE;
  return `The app could not reach Xero to check that ${document}. Check Xero is connected, then try again.`;
}

/** The short-retry Xero reads behind an officer's answer: a person waits on them (review, security 4). */
export const HAND_MADE_DOCUMENT_READ = { maxRetries: 1, maxWaitSec: 5, armTransientBreaker: false } as const;

/**
 * One invoice as Xero holds it now; undefined when Xero answers that it holds none
 * by that id; null, logged, when Xero did not answer. It never throws: each caller
 * has its own answer for "not known". Never in a transaction. `once` sends one
 * request and no more, for a caller that asks again later.
 */
export async function readInvoiceNow({ xero, tenantId }: { xero: XeroClient; tenantId: string }, invoiceId: string, workflow: string, { once = false } = {}): Promise<Invoice | null | undefined> {
  try {
    const response = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, invoiceId), {
      operation: "getInvoice", resourceType: "INVOICE", workflow, context: `${workflow}(${invoiceId})`, ...HAND_MADE_DOCUMENT_READ, ...(once ? { maxRetries: 0 } : {}),
    });
    return response.body.invoices?.[0];
  } catch (err) {
    logger.warn({ err, invoiceId, workflow }, "Could not read an invoice in Xero");
    return getXeroErrorStatusCode(err) === 404 ? undefined : null;
  }
}

/** The statuses a Xero document that records or reverses a refund may carry: approved or paid (review, money 3). */
export const LIVE_XERO_DOCUMENT_STATUSES: readonly string[] = ["AUTHORISED", "PAID"];

/** How a refusal says a document's status (trimmed, upper case) is not one of `LIVE_XERO_DOCUMENT_STATUSES`. */
export function notLiveInXero(name: string, status: string): string {
  return `${name} is ${status.toLowerCase() || "not approved"} in Xero, not approved or paid`;
}

/**
 * Xero's filter for the typed number, or the 400 the officer reads when the
 * number cannot be searched for exactly. Nothing has been asked of Xero yet.
 */
export function handMadeDocumentNumberWhere(
  field: "CreditNoteNumber" | "InvoiceNumber",
  number: string,
  refusals: { maxLength: number; invalid: string; edgeSpace: string },
): string {
  if (number.length > refusals.maxLength) throw new ManualBookingPaymentError(refusals.invalid, 400);
  try {
    return xeroWhereEquals(field, number);
  } catch (error) {
    if (!(error instanceof XeroWhereValueError)) throw error;
    // A pasted number often carries a space the officer cannot see, so that case says what to fix.
    throw new ManualBookingPaymentError(error.code === "edge-space" ? refusals.edgeSpace : refusals.invalid, 400);
  }
}

/**
 * The one document Xero holds under the typed number, approved or paid, and its
 * status as Xero spells it; otherwise the 409 the officer reads. The number is
 * matched exactly as Xero returns it, never trimmed: the typed one is never
 * repaired either (`xero-where.ts`).
 */
export function theLiveHandMadeDocument<T>(
  found: ReadonlyArray<{ document: T; id?: string; number?: string; status?: unknown }>,
  asked: HandMadeDocumentAsked,
): { document: T; status: string } {
  const { number, kind, purpose } = asked;
  const matches = found.filter((candidate) => candidate.id && candidate.number === number);
  if (matches.length === 0) throw new ManualBookingPaymentError(`Xero has no ${kind} numbered ${number}. Check the number and try again.`, 409);
  if (matches.length > 1) throw new ManualBookingPaymentError(`Xero has more than one ${kind} numbered ${number}, so the app cannot tell which you mean.`, 409);
  const { document, status: xeroStatus } = matches[0]!;
  const status = String(xeroStatus ?? "").trim().toUpperCase();
  if (!LIVE_XERO_DOCUMENT_STATUSES.includes(status)) {
    throw new ManualBookingPaymentError(`${notLiveInXero(named(asked), status)}, so it does not ${purpose}.`, 409);
  }
  return { document, status };
}

/** A hand-made document may be PAID, and Xero's help says to remove a payment before voiding one (help.xero.com/us/CreditNote-DeleteVoid). */
const VOID_IT_IN_XERO = "void it in Xero (remove any payment on it first)";

/**
 * ALP-1123: refuse a document in another currency than the refund, where US$30
 * would pass as NZ$30. `paymentInvoice` is the Xero invoice the check read, or
 * null when the payment has none; only then is it the organisation's base
 * currency. Never the club's own setting: differing from Xero there is only a
 * warning (`xero-base-currency.ts`), and would refuse every right document.
 * A currency nobody can read refuses nothing. Reads Xero, so never in a transaction.
 */
export async function refuseHandMadeDocumentInAnotherCurrency(asked: HandMadeDocumentAsked, document: { currencyCode?: unknown }, paymentInvoice: { currencyCode?: unknown } | null): Promise<void> {
  const currency = normaliseXeroCurrencyCode(document.currencyCode);
  if (currency === null) return;
  const expected = paymentInvoice ? normaliseXeroCurrencyCode(paymentInvoice.currencyCode) : await organisationCurrency(asked);
  if (expected === null || currency === expected) return;
  throw new ManualBookingPaymentError(`${named(asked)} is in ${currency} in Xero, not ${expected}, so it does not ${asked.purpose}. Check the number. If it is the right one, ${VOID_IT_IN_XERO} and make one in ${expected}.`, 409);
}

/**
 * The connected organisation's base currency, or null, logged, when it could not
 * be read now. Always a live read: another process may have reconnected Xero, and
 * the cached organisation would refuse a right document (`ORG_CACHE_TTL_MS`).
 */
async function organisationCurrency({ number, kind }: HandMadeDocumentAsked): Promise<string | null> {
  const { baseCurrency, readFailure } = await getXeroConnectedOrganisation(true);
  if (baseCurrency !== null && readFailure === null) return baseCurrency;
  logger.warn({ number, kind, readFailure }, "Xero did not give the organisation's base currency, so a hand-made document's currency was not checked (ALP-1123)");
  return null;
}

/**
 * ALP-1295: the app may itself have made this invoice, for an amount a Retry of an
 * older version then wrote over, and nothing on the row says so. So only one the
 * officer knows is their own, with nothing paid on it, is ever to be voided.
 */
const ownBookingInvoiceAdvice = (after: string) =>
  ` If you made or changed it in Xero yourself and nothing is paid on it, void it there. ${after} Otherwise leave it as it is: do not void it, remove a payment or press Retry. Ask the treasurer to check it, and any payment on it, before a bank transfer hold runs out.`;

/** ALP-1102: a reversal invoice made for two failed refunds at once is the likely one, and "none was made" would be untrue. ALP-1198: an invoice for another amount is not what the app asked for. */
const WRONG_AMOUNT_ADVICE: Partial<Record<HandMadeDocumentAsked["purpose"], string>> = {
  "reverse this refund": ` If you made one invoice for two failed refunds, ${VOID_IT_IN_XERO} and make one for each.`,
  "match this request": ownBookingInvoiceAdvice(VOIDED_INVOICE_RETRY_STEP),
  "bill this booking": ownBookingInvoiceAdvice("Then make one for the right amount, and give its number."),
  "bill this change": " If the change is billed on more than one invoice, say instead that it was billed another way.",
};

/** The refusal of a document for the wrong amount, and what to do. `expected` is already in the club's money format. */
export function wrongHandMadeAmountMessage(asked: HandMadeDocumentAsked, amountCents: number | null, expected: string, format: ClubFormat): string {
  const shown = amountCents === null ? "an amount the app cannot read" : formatCents(amountCents, format);
  return `${named(asked)} is for ${shown} in Xero, not ${expected}, so it does not ${asked.purpose}.${WRONG_AMOUNT_ADVICE[asked.purpose] ?? ""}`;
}
