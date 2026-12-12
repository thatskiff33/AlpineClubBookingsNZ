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
 * searched text.
 *
 * Exact-reference and credit-note-number lookups share this rule.
 */
const UNSAFE = /["\\\u0000-\u001f\u007f]/;

/** Why `value` cannot be matched exactly in a `where` clause, or null when it can. */
export function xeroWhereValueProblem(value: string): string | null {
  if (!value.trim()) return "it is blank";
  if (value !== value.trim()) return "it starts or ends with a space";
  if (UNSAFE.test(value)) return "it holds a quote, a backslash or a control character";
  return null;
}

/** A refused exact-match value, with its shared reason available to officer-facing callers. */
export class XeroWhereValueError extends Error {
  constructor(field: "Reference" | "CreditNoteNumber", readonly problem: string) {
    super(`A Xero ${field.toLowerCase()} cannot be searched for exactly: ${problem}.`);
    this.name = "XeroWhereValueError";
  }
}

/** The `where` clause matching `field` to exactly `value`; throws when the value is not safe to match. */
export function xeroWhereEquals(field: "Reference" | "CreditNoteNumber", value: string): string {
  const problem = xeroWhereValueProblem(value);
  if (problem) throw new XeroWhereValueError(field, problem);
  return `${field}=="${value}"`;
}
