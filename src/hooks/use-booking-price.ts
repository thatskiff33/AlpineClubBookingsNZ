"use client";

import { useCallback, useState, type SetStateAction } from "react";
import type { PromoResult } from "@/components/promo-code-input";

/** What was chosen on a price that has since been discarded, and not chosen again. */
export interface DiscardedPriceChoices {
  promoCodes: string[];
  credit: boolean;
}

interface BookingPrice<Quote> {
  priceQuote: Quote | null;
  appliedPromos: PromoResult[];
  useCredit: boolean;
  discarded: DiscardedPriceChoices;
}

const NO_PRICE: BookingPrice<never> = {
  priceQuote: null,
  appliedPromos: [],
  useCredit: false,
  discarded: { promoCodes: [], credit: false },
};

const codesOf = (promos: PromoResult[]) => promos.flatMap((promo) => (promo.code ? [promo.code] : []));

/**
 * The price of a booking that does not exist yet, for the member wizard and the
 * booking desk alike (`INV-SSOT-001`).
 *
 * The quote, the promo codes and the credit tick are held as one value because
 * each is worked out for ONE party, stay and lodge. A discount in particular is
 * a sum of cents, not a rule: taken off another party's quote it shows a wrong
 * total. So a page that changes the party, the stay or the lodge calls
 * `discardPrice`, which drops all three together, and has no way to drop one and
 * forget another.
 *
 * `discarded` is what a page shows to say a code has to be applied again. A code
 * leaves it when it is applied again, and credit when it is ticked again.
 */
export function useBookingPrice<Quote>() {
  const [price, setPrice] = useState<BookingPrice<Quote>>(NO_PRICE);

  const setPriceQuote = useCallback((priceQuote: Quote) => {
    setPrice((current) => ({ ...current, priceQuote }));
  }, []);

  const setAppliedPromos = useCallback((next: SetStateAction<PromoResult[]>) => {
    setPrice((current) => {
      const appliedPromos = typeof next === "function" ? next(current.appliedPromos) : next;
      const applied = new Set(codesOf(appliedPromos));
      const promoCodes = current.discarded.promoCodes.filter((code) => !applied.has(code));
      return { ...current, appliedPromos, discarded: { ...current.discarded, promoCodes } };
    });
  }, []);

  const setUseCredit = useCallback((useCredit: boolean) => {
    setPrice((current) => ({
      ...current,
      useCredit,
      discarded: { ...current.discarded, credit: current.discarded.credit && !useCredit },
    }));
  }, []);

  /** The party, the stay or the lodge changed. `keepCredit` is for one that keeps the credit tick. */
  const discardPrice = useCallback(({ keepCredit = false }: { keepCredit?: boolean } = {}) => {
    setPrice(({ appliedPromos, useCredit, discarded }) => ({
      priceQuote: null,
      appliedPromos: [],
      useCredit: keepCredit && useCredit,
      discarded: {
        promoCodes: [...new Set([...discarded.promoCodes, ...codesOf(appliedPromos)])],
        credit: discarded.credit || (useCredit && !keepCredit),
      },
    }));
  }, []);

  /** The booking is now for someone else: nothing carries over, not even what was discarded. */
  const resetPrice = useCallback(() => setPrice(NO_PRICE), []);

  return { ...price, setPriceQuote, setAppliedPromos, setUseCredit, discardPrice, resetPrice };
}
