// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { PromoResult } from "@/components/promo-code-input";
import { useBookingPrice } from "../use-booking-price";

const promo = (code: string): PromoResult => ({
  code,
  description: null,
  type: "FIXED_AMOUNT",
  discountCents: 5_000,
  promoAdjustmentCents: -5_000,
  totalPriceCents: 20_000,
  finalPriceCents: 15_000,
});

function priced(...codes: string[]) {
  const { result } = renderHook(() => useBookingPrice<{ totalPriceCents: number }>());
  act(() => {
    result.current.setPriceQuote({ totalPriceCents: 20_000 });
    result.current.setAppliedPromos(codes.map(promo));
    result.current.setUseCredit(true);
  });
  return result;
}

describe("useBookingPrice", () => {
  it("drops the quote, the codes and the credit tick together, and remembers what was chosen", () => {
    const price = priced("EARLY10", "WINTER");
    act(() => price.current.discardPrice());
    expect(price.current).toMatchObject({
      priceQuote: null,
      appliedPromos: [],
      useCredit: false,
      discarded: { promoCodes: ["EARLY10", "WINTER"], credit: true },
    });
  });

  it("still remembers after a second change, as every key typed in a guest's name is one", () => {
    const price = priced("EARLY10");
    act(() => price.current.discardPrice());
    act(() => price.current.discardPrice());
    expect(price.current.discarded).toEqual({ promoCodes: ["EARLY10"], credit: true });
  });

  it("forgets only the choice made again", () => {
    const price = priced("EARLY10", "WINTER");
    act(() => price.current.discardPrice());
    act(() => price.current.setAppliedPromos((current) => [...current, promo("WINTER")]));
    expect(price.current.discarded).toEqual({ promoCodes: ["EARLY10"], credit: true });
    act(() => price.current.setUseCredit(true));
    expect(price.current.discarded).toEqual({ promoCodes: ["EARLY10"], credit: false });
  });

  it("forgets the last code waiting once another is applied in its place, not one of several", () => {
    const price = priced("EARLY10", "WINTER");
    const apply = (code: string) =>
      act(() => price.current.setAppliedPromos((current) => [...current, promo(code)]));
    act(() => price.current.discardPrice());
    apply("SPRING");
    expect(price.current.discarded.promoCodes).toEqual(["EARLY10", "WINTER"]);
    apply("WINTER");
    expect(price.current.discarded.promoCodes).toEqual(["EARLY10"]);
    apply("SUMMER");
    expect(price.current.discarded.promoCodes).toEqual([]);
  });

  it("keeps the credit tick for a change that asks it to", () => {
    const price = priced("EARLY10");
    act(() => price.current.discardPrice({ keepCredit: true }));
    expect(price.current).toMatchObject({
      priceQuote: null,
      appliedPromos: [],
      useCredit: true,
      discarded: { promoCodes: ["EARLY10"], credit: false },
    });
  });

  it("starts again from nothing for another member", () => {
    const price = priced("EARLY10");
    act(() => price.current.discardPrice());
    act(() => price.current.resetPrice());
    expect(price.current).toMatchObject({
      priceQuote: null,
      appliedPromos: [],
      useCredit: false,
      discarded: { promoCodes: [], credit: false },
    });
  });
});
