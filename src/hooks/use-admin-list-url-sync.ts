"use client";

import { useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { replaceOwnSearch, searchOf } from "@/hooks/own-address";

/**
 * Keeps an admin list's address bar at `target`, the address its filters,
 * sort and page would write (#5295). The one place for this sync, so every
 * list compares the same way.
 *
 * Only the query is compared and written (`replaceOwnSearch`): the path is
 * the page's own whichever served form of it the browser shows
 * (`servedAdminPathname`, docs/ARCHITECTURE.md), and writing it natively
 * keeps the page's `<title>` that a soft navigation dropped (#5155).
 */
export function useAdminListUrlSync(target: string): void {
  const currentSearch = useSearchParams().toString();
  const targetSearch = searchOf(target);

  useEffect(() => {
    if (targetSearch !== currentSearch) replaceOwnSearch(targetSearch);
  }, [currentSearch, targetSearch]);
}
