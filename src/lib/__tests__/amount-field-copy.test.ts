import { describe, expect, it } from "vitest";

import { amountFieldLabel, invalidAmountMessage } from "@/lib/amount-field-copy";
import type { ClubFormat } from "@/lib/club-format";

import {
  CLUB_FORMAT_TEST,
  CLUB_FORMAT_TEST_OTHER,
} from "./support/club-format-fixture";

/**
 * What an amount box is called and what it says when it refuses (#5748).
 *
 * The bug these catch: a label or refusal that names dollars, or shows a "$",
 * to a club that charges in another currency. So every sentence is asked for
 * under the New Zealand defaults AND under a euro club writing in German
 * format, which puts the symbol AFTER the number and a comma where the box
 * takes a point. That second club is the one the old "in dollars and cents"
 * wording misled.
 */
const NZ = CLUB_FORMAT_TEST;
/** A comma-decimal locale with a trailing symbol; `Intl` joins the two with a no-break space. */
const DE: ClubFormat = { currencyCode: "EUR", locale: "de-DE" };

describe("amountFieldLabel", () => {
  it("names the club's currency code after the field's name", () => {
    expect(amountFieldLabel("Amount", NZ)).toBe("Amount (NZD)");
    expect(amountFieldLabel("Amount", DE)).toBe("Amount (EUR)");
    expect(amountFieldLabel("Refund Amount", CLUB_FORMAT_TEST_OTHER)).toBe("Refund Amount (CHF)");
  });

  it("puts a qualifier after the code", () => {
    expect(amountFieldLabel("Requested amount", NZ, "optional")).toBe(
      "Requested amount (NZD, optional)",
    );
    expect(amountFieldLabel("Requested amount", DE, "optional")).toBe(
      "Requested amount (EUR, optional)",
    );
  });
});

describe("invalidAmountMessage", () => {
  it("shows one amount as the club writes it and as the box takes it", () => {
    expect(invalidAmountMessage(NZ)).toBe("Enter an amount. For $25.00, enter 25.00.");
    // The euro club writes a comma and must still type a point.
    expect(invalidAmountMessage(DE)).toBe(
      "Enter an amount. For 25,00 €, enter 25.00.",
    );
  });

  it("never names a currency the club did not choose", () => {
    for (const format of [DE, CLUB_FORMAT_TEST_OTHER]) {
      const everyVariant = [
        invalidAmountMessage(format),
        invalidAmountMessage(format, { what: "a fee", exampleCents: 4_550 }),
        invalidAmountMessage(format, { negative: "to take credit away" }),
        invalidAmountMessage(format, { refuses: "no thousands separator or leading zero" }),
      ].join(" ");
      expect(everyVariant).not.toMatch(/\$|dollar|cents|NZD/i);
    }
  });

  it("says what to enter where the form has a better noun than 'an amount'", () => {
    expect(invalidAmountMessage(NZ, { what: "a fee" })).toBe(
      "Enter a fee. For $25.00, enter 25.00.",
    );
    expect(invalidAmountMessage(DE, { what: "the option 1 total" })).toBe(
      "Enter the option 1 total. For 25,00 €, enter 25.00.",
    );
  });

  it("keeps the Unallocated Payments sentence #5709 shipped", () => {
    expect(invalidAmountMessage(NZ, { what: "a positive amount" })).toBe(
      "Enter a positive amount. For $25.00, enter 25.00.",
    );
  });

  it("uses the form's own example in both halves", () => {
    expect(invalidAmountMessage(NZ, { exampleCents: 4_550 })).toBe(
      "Enter an amount. For $45.50, enter 45.50.",
    );
    expect(invalidAmountMessage(DE, { exampleCents: 12_500 })).toBe(
      "Enter an amount. For 125,00 €, enter 125.00.",
    );
  });

  it("offers the negative only where the form allows one, and says what it does", () => {
    expect(invalidAmountMessage(NZ, { negative: "to take credit away" })).toBe(
      "Enter an amount. For $25.00, enter 25.00, or -25.00 to take credit away.",
    );
    expect(invalidAmountMessage(DE, { negative: "to take credit away" })).toBe(
      "Enter an amount. For 25,00 €, enter 25.00, or -25.00 to take credit away.",
    );
    expect(invalidAmountMessage(NZ)).not.toContain("-25.00");
  });

  it("lists what the box turns down that the example cannot show", () => {
    expect(
      invalidAmountMessage(NZ, {
        exampleCents: 12_500,
        refuses: "no currency symbol, thousands separator, or leading zero",
      }),
    ).toBe(
      "Enter an amount. For $125.00, enter 125.00 — no currency symbol, thousands separator, or leading zero.",
    );
  });
});
