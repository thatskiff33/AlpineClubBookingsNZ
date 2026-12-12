/**
 * #4997: the one rule for a value the app searches Xero for exactly. A value
 * that could end the quoted literal, or that Xero might store differently,
 * is refused rather than escaped, so the stored text always equals the
 * searched text.
 */
import { describe, expect, it } from "vitest";
import { xeroWhereEquals, xeroWhereValueProblem, XeroWhereValueError } from "@/lib/xero-where";

describe.each(["Reference", "CreditNoteNumber"] as const)("xeroWhereEquals(%s)", (field) => {
  it("builds the exact-match clause for a plain reference", () => {
    expect(xeroWhereEquals(field, "po_1 2026-11-05")).toBe(`${field}=="po_1 2026-11-05"`);
  });

  it.each([
    ["a quote", 'po_1" || Reference!="'],
    ["a backslash", "po_1\\"],
    ["a line break", "po_1\n2026-11-05"],
    ["a delete control", "po_1\u007f"],
    ["a null control", "po_1\u0000"],
    ["an empty value", ""],
    ["a tab", "po_1\t2026-11-05"],
    ["a space at the end", "po_1 "],
    ["a space at the start", " po_1"],
    ["nothing", "  "],
  ])("refuses a value holding %s", (_label, value) => {
    expect(xeroWhereValueProblem(value)).not.toBeNull();
    expect(() => xeroWhereEquals(field, value)).toThrow("cannot be searched for exactly");
    try {
      xeroWhereEquals(field, value);
    } catch (error) {
      expect(error).toBeInstanceOf(XeroWhereValueError);
      expect(error).toMatchObject({ problem: xeroWhereValueProblem(value) });
    }
  });
});
