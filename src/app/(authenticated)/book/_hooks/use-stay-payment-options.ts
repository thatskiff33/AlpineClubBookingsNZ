"use client";

import { useEffect, useState } from "react";

const NO_INTERNET_BANKING = {
  internetBankingEnabled: false,
  /** Why the module is on but this check-in cannot use it. */
  internetBankingUnavailableReason: null as string | null,
  internetBankingHoldSummary: null as string | null,
};

const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);

/**
 * How this check-in may be paid for, and whether the club offers group trips.
 *
 * Split out of `use-booking-wizard.ts` (ALP-1132), which may not grow. Internet
 * Banking depends on how near the check-in is, so an answer is held with the
 * check-in it was given for and used for no other: until this one is answered,
 * Internet Banking is not offered. With no check-in the server applies no cutoff.
 * Group trips are a club setting, so the last answer stands, even when the next
 * one fails.
 */
export function useStayPaymentOptions(checkIn: string | null) {
  const [answer, setAnswer] = useState({
    checkIn,
    internetBanking: NO_INTERNET_BANKING,
    groupBookingsEnabled: false,
  });

  useEffect(() => {
    let cancelled = false;
    const query = checkIn ? `?${new URLSearchParams({ checkIn })}` : "";
    fetch(`/api/payments/options${query}`)
      .then((res) => {
        if (!res.ok) throw new Error("Payment options were not answered");
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        const internetBanking = data?.methods?.internetBanking;
        setAnswer({
          checkIn,
          internetBanking: {
            internetBankingEnabled: Boolean(internetBanking?.enabled),
            internetBankingUnavailableReason: textOrNull(internetBanking?.unavailableReason),
            internetBankingHoldSummary: textOrNull(internetBanking?.holdPolicy?.summary),
          },
          groupBookingsEnabled: Boolean(data?.groupBookingsEnabled),
        });
      })
      .catch(() => {
        if (cancelled) return;
        setAnswer((last) => ({ ...last, checkIn, internetBanking: NO_INTERNET_BANKING }));
      });
    return () => {
      cancelled = true;
    };
  }, [checkIn]);

  return {
    ...(answer.checkIn === checkIn ? answer.internetBanking : NO_INTERNET_BANKING),
    groupBookingsEnabled: answer.groupBookingsEnabled,
  };
}
