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
 * #5473: whether a stored response names an invoice or a credit note Xero
 * made, read as `responseNamesXeroInvoice` reads an invoice.
 */
export function responseNamesXeroDocument(value: unknown): boolean {
  return responseNamesKey(value, /^(xero)?(invoice|credit_?note)_?id$/i, 0);
}

function responseNamesKey(value: unknown, idKey: RegExp, depth: number): boolean {
  if (depth > 6 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((entry) => responseNamesKey(entry, idKey, depth + 1));
  return Object.entries(value as Record<string, unknown>).some(([key, entry]) =>
    idKey.test(key) ? typeof entry === "string" && entry.length > 0 : responseNamesKey(entry, idKey, depth + 1),
  );
}
