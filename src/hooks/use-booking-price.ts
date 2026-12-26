"use client";

import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { PromoResult } from "@/components/promo-code-input";

/** What was chosen on a price that has since been discarded, and not chosen again. */
export interface DiscardedPriceChoices {
  promoCodes: string[];
  credit: boolean;
}

/** One request for a price, and whether its answer still belongs to the page. */
export interface QuoteRequest {
  signal: AbortSignal;
  isCurrent: () => boolean;
  /** The request has ended. Says nothing about a newer one still being worked out. */
  finish: () => void;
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
 * `discardPrice`, which drops the three together. The page still holds the party
 * and the stay, so making that call is up to the page.
 *
 * A price still being worked out belongs to the same party, stay and lodge
 * (ALP-1132). `startQuote` is how a page asks for one, `discardPrice` and
 * `resetPrice` drop it with the rest, and a page that goes back a step calls
 * `dropPendingQuote`. An answer is used only while `isCurrent()`, because
 * aborting the request cannot take back a reply that has already arrived.
 *
 * `discarded` is what a page shows to say a code has to be applied again. A code
 * leaves it when it is applied again, or when it is the only one left and another
 * is applied in its place. Credit leaves it when it is ticked again.
 */
export function useBookingPrice<Quote>() {
  const [price, setPrice] = useState<BookingPrice<Quote>>(NO_PRICE);
  const [priceLoading, setPriceLoading] = useState(false);
  const quoteSequenceRef = useRef(0);
  const quoteAbortRef = useRef<AbortController | null>(null);

  const dropPendingQuote = useCallback(() => {
    quoteSequenceRef.current += 1;
    quoteAbortRef.current?.abort();
    quoteAbortRef.current = null;
    setPriceLoading(false);
  }, []);
  useEffect(() => dropPendingQuote, [dropPendingQuote]);

  /**
   * Is the quote now on the page, or on its way to it, still the one there later?
   * THE ONE TEST of whether a late answer still belongs to the page: changing the
   * party, the stay, the lodge or the member, and going back a step, all drop it.
   */
  const watchQuote = useCallback(() => {
    const sequence = quoteSequenceRef.current;
    return () => sequence === quoteSequenceRef.current;
  }, []);

  /** Ask for a price in place of any other still being worked out. */
  const startQuote = useCallback((): QuoteRequest => {
    dropPendingQuote();
    const controller = new AbortController();
    quoteAbortRef.current = controller;
    setPriceLoading(true);
    const isCurrent = watchQuote();
    return {
      signal: controller.signal,
      isCurrent,
      finish: () => {
        if (isCurrent()) setPriceLoading(false);
      },
    };
  }, [dropPendingQuote, watchQuote]);

  const setPriceQuote = useCallback((priceQuote: Quote) => {
    setPrice((current) => ({ ...current, priceQuote }));
  }, []);

  const setAppliedPromos = useCallback((next: SetStateAction<PromoResult[]>) => {
    setPrice((current) => {
      const appliedPromos = typeof next === "function" ? next(current.appliedPromos) : next;
      const applied = codesOf(appliedPromos);
      const waiting = current.discarded.promoCodes;
      const before = new Set([...waiting, ...codesOf(current.appliedPromos)]);
      const replaced = waiting.length === 1 && applied.some((code) => !before.has(code));
      const promoCodes = replaced ? [] : waiting.filter((code) => !applied.includes(code));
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

  /** The party, the stay or the lodge changed. `keepCredit` leaves the credit tick, for a stay put back as it was. */
  const discardPrice = useCallback(({ keepCredit = false }: { keepCredit?: boolean } = {}) => {
    dropPendingQuote();
    setPrice(({ appliedPromos, useCredit, discarded }) => ({
      priceQuote: null,
      appliedPromos: [],
      useCredit: keepCredit && useCredit,
      discarded: {
        promoCodes: [...new Set([...discarded.promoCodes, ...codesOf(appliedPromos)])],
        credit: discarded.credit || (useCredit && !keepCredit),
      },
    }));
  }, [dropPendingQuote]);

  /** The booking is now for someone else: nothing carries over, not even what was discarded. */
  const resetPrice = useCallback(() => {
    dropPendingQuote();
    setPrice(NO_PRICE);
  }, [dropPendingQuote]);

  return {
    ...price,
    priceLoading,
    setPriceQuote,
    setAppliedPromos,
    setUseCredit,
    discardPrice,
    resetPrice,
    startQuote,
    watchQuote,
    dropPendingQuote,
  };
}
