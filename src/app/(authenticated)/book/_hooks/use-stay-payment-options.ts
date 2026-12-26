"use client";

import { useEffect, useState } from "react";

const NO_OPTIONS = {
  internetBankingEnabled: false,
  /** Why the module is on but this check-in cannot use it. */
  internetBankingUnavailableReason: null as string | null,
  internetBankingHoldSummary: null as string | null,
  groupBookingsEnabled: false,
};

const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);

/**
 * How this check-in may be paid for, and whether the club offers group trips.
 *
 * Split out of `use-booking-wizard.ts` (ALP-1132), which may not grow. Internet
 * Banking depends on how near the check-in is, so an answer for a check-in the
 * member has since changed is ignored: the last one to arrive used to win.
 */
export function useStayPaymentOptions(checkIn: string | null) {
  const [options, setOptions] = useState(NO_OPTIONS);

  useEffect(() => {
    let cancelled = false;
    const query = checkIn ? `?${new URLSearchParams({ checkIn })}` : "";
    fetch(`/api/payments/options${query}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        const internetBanking = data?.methods?.internetBanking;
        setOptions({
          internetBankingEnabled: Boolean(internetBanking?.enabled),
          internetBankingUnavailableReason: textOrNull(internetBanking?.unavailableReason),
          internetBankingHoldSummary: textOrNull(internetBanking?.holdPolicy?.summary),
          groupBookingsEnabled: Boolean(data?.groupBookingsEnabled),
        });
      })
      .catch(() => {
        if (cancelled) return;
        setOptions(({ groupBookingsEnabled }) => ({ ...NO_OPTIONS, groupBookingsEnabled }));
      });
    return () => {
      cancelled = true;
    };
  }, [checkIn]);

  return options;
}
