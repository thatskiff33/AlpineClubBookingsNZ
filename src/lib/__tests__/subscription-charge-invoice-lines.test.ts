import { describe, expect, it } from "vitest";

import { chargeInvoiceLines, type ChargeLineSource } from "@/lib/subscription-charge-invoice-lines";

const charge = (over: Partial<ChargeLineSource> = {}): ChargeLineSource => ({
  seasonYear: 2026,
  coveredMonths: 12,
  chargedAmountCents: 11_500,
  membershipTypeName: "Full",
  subscriptionCategoryName: null,
  xeroAccountCode: "205",
  xeroItemCode: "FULL",
  components: [],
  ...over,
});

describe("the lines of a subscription charge's invoice (ALP-1445, INV-SSOT)", () => {
  it("gives a charge with no saved lines one line, with its own amount, account and item code", () => {
    const [line, ...rest] = chargeInvoiceLines(charge(), 3);
    expect(rest).toEqual([]);
    expect(line).toMatchObject({ amountCents: 11_500, accountCode: "205", itemCode: "FULL" });
    expect(line.description).toContain("Full");
    expect(line.description).toContain("(12 months)");
  });

  it("gives the saved lines as they were kept, and not the charge's own codes", () => {
    const components = [
      { chargedAmountCents: 10_000, xeroAccountCode: "203", xeroItemCode: null, description: "Full membership, as first billed" },
      { chargedAmountCents: 1_500, xeroAccountCode: "210", xeroItemCode: "LEVY", description: "Levy, as first billed" },
    ];
    expect(chargeInvoiceLines(charge({ components }), 3)).toEqual([
      { amountCents: 10_000, accountCode: "203", itemCode: null, description: "Full membership, as first billed" },
      { amountCents: 1_500, accountCode: "210", itemCode: "LEVY", description: "Levy, as first billed" },
    ]);
  });
});
