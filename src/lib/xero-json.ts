/**
 * Shared JSON-guard micro-helpers for the Xero integration modules.
 *
 * These small `unknown`-narrowing helpers were previously duplicated verbatim
 * across several xero-* modules (#1208). They live here so each module imports
 * one shared copy instead of re-declaring its own. Internal to the Xero
 * subsystem — not part of the `@/lib/xero` compatibility facade surface.
 */

import type { LineItem } from "xero-node";

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

export function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * #4525 (Ledger M13, `INV-SSOT`): the lines an ACCREC invoice operation sent,
 * read from its stored request (`requestPayload.invoices[0].lineItems`) as
 * stored, or null where the row stores none, beside the line-amount basis that
 * stored invoice was raised under (#4632: `invoices[0].lineAmountTypes`, or null
 * where it holds none). The one reader of that shape for every export-manifest
 * replay (the primary booking invoice and the failed-later refund reversal); an
 * empty stored array is returned as stored, so its manifest records the
 * mismatch rather than skipping it.
 */
export function storedInvoiceRequestLines(
  requestPayload: unknown,
): { storedLines: LineItem[] | null; storedLineAmountTypes: string | null } {
  const invoices = asRecord(requestPayload)?.invoices;
  const invoice = Array.isArray(invoices) ? asRecord(invoices[0]) : undefined;
  const lines = invoice?.lineItems;
  const basis = invoice?.lineAmountTypes;
  return {
    storedLines: Array.isArray(lines) ? (lines as LineItem[]) : null,
    storedLineAmountTypes: typeof basis === "string" ? basis : null,
  };
}

/**
 * #5473 (`INV-SSOT`): the lines a credit-note operation sent, read from its
 * stored request (`requestPayload.creditNotes[0].lineItems`) as stored, or null
 * where the row stores none. The credit-note twin of `storedInvoiceRequestLines`.
 */
export function storedCreditNoteRequestLines(requestPayload: unknown): LineItem[] | null {
  const notes = asRecord(requestPayload)?.creditNotes;
  const lines = Array.isArray(notes) ? asRecord(notes[0])?.lineItems : undefined;
  return Array.isArray(lines) ? (lines as LineItem[]) : null;
}

/**
 * #3953 round 9: whether a Xero operation's stored response names an invoice
 * Xero made (any `InvoiceID`-like key holding an id, nested up to six deep) -
 * then the row is not unsent. #4494 reads it for a gap invoice too.
 */
export function responseNamesXeroInvoice(value: unknown): boolean {
  return responseNamesKey(value, /^(xero)?invoice_?id$/i, 0);
}

/**
 * #5473: whether a stored response names an invoice, a credit note, a bank
 * transaction or a bank transfer (#4997) Xero made, read as `responseNamesXeroInvoice` reads an invoice, with two
 * differences. A failed call's response is stored as the JSON text xero-node
 * rejected with, so text is parsed first. And an all-zero id names nothing:
 * Xero's validation-error replies may echo the refused document with
 * `00000000-0000-0000-0000-000000000000` (not confirmed against Xero; ignoring
 * such an id costs nothing if they never do).
 */
export function responseNamesXeroDocument(value: unknown): boolean {
  const namesOne = (stored: unknown) => responseNamesKey(stored, /^(xero)?(invoice|credit_?note|bank_?transaction|bank_?transfer)_?id$/i, 0, (id) => /[^0-]/.test(id));
  return namesOne(value) || namesOne(parsedStoredResponse(value));
}

/**
 * #5473 review: the mark `withXeroRetry` puts on the error it throws when an
 * earlier try in the same call ended with no answer from Xero (a 5xx or a
 * timeout, the tries it repeats). Only the last try's error is thrown and
 * stored, so without the mark a create Xero applied and then rate-limited on
 * the repeat would read as a plain refusal.
 */
const EARLIER_TRY_UNANSWERED_MARK = "earlierTryUnanswered";

/**
 * ALP-1270 (`INV-INT-058`): the mark `withXeroRequestTimeLimit` puts on the
 * error of a WRITE that went out and may have been made: the connection dropped,
 * or Xero answered with an error of its own. The operation then fails under
 * `XERO_WRITE_UNANSWERED_ERROR_CODE` (`namedXeroErrorCode`).
 */
const WRITE_UNANSWERED_MARK = "writeUnanswered";

const MARKS = [EARLIER_TRY_UNANSWERED_MARK, WRITE_UNANSWERED_MARK] as const;

/**
 * Marks a thrown Xero error so the mark reaches the stored response: an own
 * property on an Error or an object, a top-level key in the JSON text xero-node
 * rejects with. Its status and words stay. Text that is not a JSON object is
 * returned as it is: it holds no status, so it never reads as a refusal.
 */
function withMark(error: unknown, mark: (typeof MARKS)[number]): unknown {
  if (typeof error === "string") {
    const parsed = asRecord(parsedStoredResponse(error));
    return parsed ? JSON.stringify({ ...parsed, [mark]: true }) : error;
  }
  if (error === null || typeof error !== "object") return error;
  if (!Object.isExtensible(error)) return error instanceof Error ? error : { ...error, [mark]: true };
  (error as Record<string, unknown>)[mark] = true;
  return error;
}

/** See `EARLIER_TRY_UNANSWERED_MARK`. */
export const markXeroErrorAfterUnansweredTry = (error: unknown): unknown => withMark(error, EARLIER_TRY_UNANSWERED_MARK);

/** See `WRITE_UNANSWERED_MARK`. Bare text has nowhere to carry a mark, so it becomes an Error of the same words. */
export const markXeroWriteUnanswered = (error: unknown): unknown =>
  withMark(typeof error === "string" && !asRecord(parsedStoredResponse(error)) ? new Error(error) : error, WRITE_UNANSWERED_MARK);

/** Whether a thrown or stored error is of a write Xero gave no clear answer to, on this try or an earlier one of the same call. */
export const xeroWriteWentUnanswered = (value: unknown): boolean => asRecord(parsedStoredResponse(value))?.[WRITE_UNANSWERED_MARK] === true;

/**
 * What the tries of one call have left in doubt, for the error it throws in the
 * end (`withXeroRetry`): only the last try's is thrown, whatever that one met.
 */
export function earlierXeroTries() {
  let tryUnanswered = false;
  let writeUnanswered = false;
  return {
    /** Every failed try, the last one too. */
    met(error: unknown): void { writeUnanswered ||= xeroWriteWentUnanswered(error); },
    /** A 5xx is about to be sent again. */
    repeatsUnanswered(): void { tryUnanswered = true; },
    mark(error: unknown): unknown {
      const marked = tryUnanswered ? markXeroErrorAfterUnansweredTry(error) : error;
      return writeUnanswered ? markXeroWriteUnanswered(marked) : marked;
    },
  };
}

/**
 * #5473 review: whether a create's stored response PROVES Xero refused it and
 * raised nothing. Only two stored shapes do: xero-node's own rejection
 * (`response.statusCode`) with a 4xx other than 408, so a validation refusal
 * or a 429; and the daily-limit error, which is minted from a 429 or before
 * any request leaves. Neither counts when the response also names a document
 * (`responseNamesXeroDocument`), or when it carries the mark that an earlier
 * try in the same call went unanswered (`markXeroErrorAfterUnansweredTry`):
 * that try may have raised the document. Everything else is unknown: a
 * timeout, a 5xx, a lost connection, no response at all, or any other error.
 */
export function responseProvesXeroRefusedCreate(value: unknown): boolean {
  return !responseNamesXeroDocument(value) && xeroAnsweredWithRefusal(value);
}

/**
 * ALP-1270: whether Xero answered with a refusal, whatever the answer names. A
 * refused payment, allocation or update may name the invoice it was for, which
 * was there before: that puts nothing in doubt.
 */
export function xeroAnsweredWithRefusal(value: unknown): boolean {
  const reply = asRecord(parsedStoredResponse(value));
  if (reply?.[EARLIER_TRY_UNANSWERED_MARK] === true) return false;
  if (reply?.name === "XeroDailyLimitError") return true;
  const status = asRecord(reply?.response)?.statusCode;
  return typeof status === "number" && status >= 400 && status <= 499 && status !== 408;
}

/**
 * ALP-1154: whether a failed call never opened a connection to Xero, so nothing
 * it carried can be there: the address refused it or never answered as it was
 * being opened, or its name could not be looked up. Read from the text xero-node rejects with for such a call
 * (`response.statusCode` 0 and Node's own message as `response.body`). Not where
 * an earlier try in the same call went unanswered. Anything else with no status
 * (a reset, a time-out, several addresses refused at once) stays unknown.
 */
export function xeroConnectionNeverOpened(value: unknown): boolean {
  const reply = asRecord(parsedStoredResponse(value));
  if (!reply || reply[EARLIER_TRY_UNANSWERED_MARK] === true) return false;
  const response = asRecord(reply.response);
  return response?.statusCode === 0 && typeof response.body === "string" && /^(connect (ECONNREFUSED|ETIMEDOUT)|getaddrinfo (ENOTFOUND|EAI_AGAIN)) /.test(response.body);
}

/**
 * ALP-1270: whether a stored response, by itself, leaves it open that Xero made
 * what was sent: Xero's own error (5xx, 408), a connection that dropped, or an
 * earlier try of the call that ended so. For a row that failed before such an
 * ending had a code of its own. An error of the app's own says nothing here.
 */
export function storedResponseLeavesDoubt(value: unknown): boolean {
  const reply = asRecord(parsedStoredResponse(value));
  if (reply?.[EARLIER_TRY_UNANSWERED_MARK] === true) return true;
  const status = asRecord(reply?.response)?.statusCode;
  return typeof status === "number" && !xeroAnsweredWithRefusal(value) && !xeroConnectionNeverOpened(value);
}

/** ALP-1154: whether a failed create's error or stored response shows it left nothing in Xero: Xero refused it, or it never got there. */
export const createLeftNothingInXero = (value: unknown): boolean => responseProvesXeroRefusedCreate(value) || xeroConnectionNeverOpened(value) || xeroRefusedBeforeSending(value);

/** The app's own pause or environment gate refused the call before any request (`preHttp`), and no earlier try went unanswered. */
function xeroRefusedBeforeSending(value: unknown): boolean {
  const reply = asRecord(parsedStoredResponse(value));
  return reply?.preHttp === true && reply[EARLIER_TRY_UNANSWERED_MARK] !== true;
}

/**
 * A stored response as an object. `failXeroSyncOperation` stores xero-node's
 * rejection as the JSON text it arrived as. The outbox then fails the same row
 * again with whatever the sender rethrew, and wraps a thrown string in an Error
 * first (`processQueuedXeroOutboxOperations`), so on a queued operation that
 * text sits in the stored Error's `message`: read there too, or no queued
 * refusal would ever read as one. The marks on the stored Error itself are kept.
 */
function parsedStoredResponse(value: unknown): unknown {
  const stored = asRecord(value);
  const text = typeof value === "string" ? value : typeof stored?.name === "string" ? stored.message : undefined;
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return value;
  try {
    const parsed: unknown = JSON.parse(text);
    const reply = asRecord(parsed);
    const kept = MARKS.filter((mark) => stored?.[mark] === true);
    return reply ? { ...reply, ...Object.fromEntries(kept.map((mark) => [mark, true])) } : parsed;
  } catch {
    return value;
  }
}

function responseNamesKey(value: unknown, idKey: RegExp, depth: number, namesOne: (id: string) => boolean = (id) => id.length > 0): boolean {
  if (depth > 6 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((entry) => responseNamesKey(entry, idKey, depth + 1, namesOne));
  return Object.entries(value as Record<string, unknown>).some(([key, entry]) =>
    idKey.test(key) ? typeof entry === "string" && namesOne(entry) : responseNamesKey(entry, idKey, depth + 1, namesOne),
  );
}
