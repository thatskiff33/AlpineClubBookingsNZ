/**
 * #4997: the one rule for a value the app searches Xero for exactly. A value
 * that could end the quoted literal, or that Xero might store differently,
 * is refused rather than escaped, so the stored text always equals the
 * searched text.
 */
import { describe, expect, it } from "vitest";
import { assertXeroWhereValue, xeroWhereEquals, xeroWhereValueProblem, XeroWhereValueError } from "@/lib/xero-where";

function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

describe.each([
  ["Reference", "reference"],
  ["CreditNoteNumber", "credit note number"],
] as const)("xeroWhereEquals(%s)", (field, named) => {
  it.each([
    ["a plain value", "po_1"],
    ["spaces inside the value", "po_1 2026-11-05"],
    ["punctuation that is not a quote", "CN-0123/A (re-issue) #2"],
  ])("builds the exact-match clause for %s, unchanged", (_label, value) => {
    expect(xeroWhereValueProblem(value)).toBeNull();
    expect(xeroWhereEquals(field, value)).toBe(`${field}=="${value}"`);
  });

  it.each([
    ["a quote", 'po_1" || Reference!="', "unsafe-character"],
    ["a backslash", "po_1\\", "unsafe-character"],
    ["a line break", "po_1\n2026-11-05", "unsafe-character"],
    ["a tab inside", "po_1\t2026-11-05", "unsafe-character"],
    ["a null control", "po\u00001", "unsafe-character"],
    ["a delete control", "po_1\u007f", "unsafe-character"],
    ["a space at the end", "po_1 ", "edge-space"],
    ["a space at the start", " po_1", "edge-space"],
    ["a line break at the end", "po_1\n", "edge-space"],
    ["only spaces", "  ", "blank"],
    ["nothing at all", "", "blank"],
  ] as const)("refuses a value holding %s, and says which part of the rule it broke", (_label, value, code) => {
    const problem = xeroWhereValueProblem(value);
    expect(problem).not.toBeNull();
    const error = refusal(() => xeroWhereEquals(field, value));
    expect(error).toBeInstanceOf(XeroWhereValueError);
    expect(error).toMatchObject({
      code,
      message: `A Xero ${named} cannot be searched for exactly: ${problem}.`,
    });
  });
});

describe("assertXeroWhereValue", () => {
  it("refuses exactly what the builder refuses, with the same error, and passes a safe value", () => {
    for (const value of ['a"b', "a\\b", " a", "a\n", ""]) {
      expect(refusal(() => assertXeroWhereValue("Reference", value))).toEqual(refusal(() => xeroWhereEquals("Reference", value)));
      expect(refusal(() => assertXeroWhereValue("Reference", value))).toBeInstanceOf(XeroWhereValueError);
    }
    expect(() => assertXeroWhereValue("Reference", "App credit lot v2")).not.toThrow();
  });
});
