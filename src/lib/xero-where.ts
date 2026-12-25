/**
 * A value matched exactly in a Xero `where` clause, such as
 * `Reference=="po_1 2026-11-05"` (#4997, `INV-SSOT-001`).
 *
 * Xero's filter is a quoted string literal, so a quote or a backslash in the
 * value would end it or escape out of it. A line break, any other control
 * character, or a space at either end is refused too: the app compares what
 * Xero holds to the value exactly, and a value Xero might store differently
 * would never match the document the app itself created. Refusing the value
 * is safer than escaping it, because the stored text then always equals the
 * searched text. A value is never trimmed or repaired here either: the caller
 * is told why, and says so in its own words.
 *
 * Every exact-reference and document-number lookup builds its clause here;
 * `xero-where-census.test.ts` fails on one written by hand under `src/lib`.
 */
const UNSAFE = /["\\\u0000-\u001f\u007f]/;

/** Why a value is refused, in words that finish "the value cannot be used: …". */
const PROBLEMS = {
  blank: "it is blank",
  "edge-space": "it starts or ends with a space",
  "unsafe-character": "it holds a quote, a backslash or a control character",
} as const;
type XeroWhereValueProblemCode = keyof typeof PROBLEMS;

function problemCode(value: string): XeroWhereValueProblemCode | null {
  if (!value.trim()) return "blank";
  if (value !== value.trim()) return "edge-space";
  if (UNSAFE.test(value)) return "unsafe-character";
  return null;
}

/** Why `value` cannot be matched exactly in a `where` clause, or null when it can. */
export function xeroWhereValueProblem(value: string): string | null {
  const code = problemCode(value);
  return code && PROBLEMS[code];
}

/** The fields the app searches for exactly, each with the name a refusal gives it. */
const FIELD_NAMES = {
  Reference: "reference",
  CreditNoteNumber: "credit note number",
  InvoiceNumber: "invoice number",
} as const;
type XeroWhereField = keyof typeof FIELD_NAMES;

/**
 * A value `xeroWhereEquals` refused. `code` names which part of the rule it
 * broke, so a caller that words its own refusal for an officer branches on
 * that, never on the message.
 */
export class XeroWhereValueError extends Error {
  override readonly name = "XeroWhereValueError";
  constructor(field: XeroWhereField, readonly code: XeroWhereValueProblemCode) {
    super(`A Xero ${FIELD_NAMES[field]} cannot be searched for exactly: ${PROBLEMS[code]}.`);
  }
}

/**
 * Throws `XeroWhereValueError` when `value` cannot be matched exactly. A writer
 * calls this before its first step with a lasting effect (a Xero contact, an
 * operation row, a link change), so a reference it can never search for is
 * refused before anything is found, created or changed.
 */
export function assertXeroWhereValue(field: XeroWhereField, value: string): void {
  const code = problemCode(value);
  if (code) throw new XeroWhereValueError(field, code);
}

/** The `where` clause matching `field` to exactly `value`; throws `XeroWhereValueError` when the value is not safe to match. */
export function xeroWhereEquals(field: XeroWhereField, value: string): string {
  assertXeroWhereValue(field, value);
  return `${field}=="${value}"`;
}
