import { describe, expect, it, vi } from "vitest";

// The read module reaches the Prisma client through the give-back read; the guard under test is pure.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { EditPriceChangedError } from "@/lib/edit-quoted-figures";
import { settledAsQuoted } from "@/lib/edit-quoted-figures-read";

const bound = {
  newFinalPriceCents: 10000,
  priceDiffCents: -12000,
  changeFeeCents: 0,
  netChargeCents: -12000,
  unpaidAskOffsetCents: 2000,
  refundOfferCents: 5000,
  creditOfferCents: 8000,
  appliedCreditGiveBackCents: 1500,
};

describe("settledAsQuoted (#5516, INV-MOD-064)", () => {
  it("passes a settlement whose give-back matches the bound figure", () => {
    const settled = { appliedCreditGivenBackCents: 1500 };
    expect(settledAsQuoted(bound, settled)).toBe(settled);
  });

  it("refuses a give-back that moved under the ledger key, reporting the settled figure", () => {
    const moved = { appliedCreditGivenBackCents: 1499 };
    expect(() => settledAsQuoted(bound, moved)).toThrow(EditPriceChangedError);
    try { settledAsQuoted(bound, moved); } catch (error) {
      expect(error).toMatchObject({ figures: { ...bound, appliedCreditGiveBackCents: 1499 } });
    }
  });

  it("does not compare with no quote, or an untiered (finished-stay) give-back", () => {
    const moved = { appliedCreditGivenBackCents: 0 };
    expect(settledAsQuoted(undefined, moved)).toBe(moved);
    expect(settledAsQuoted(bound, moved, true)).toBe(moved);
  });
});
