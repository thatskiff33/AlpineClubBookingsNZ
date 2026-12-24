import { useEffect, useState } from "react";
import { readLoadedList } from "@/hooks/loaded-reply";
import { ADMIN_LOAD_FAILED_ERROR, ADMIN_LOAD_NETWORK_ERROR } from "@/lib/admin-query-error";
import { refusalMessageOr } from "@/lib/api-error-message";
import type { EligibleMember } from "./assignment-form";

export const ELIGIBLE_MEMBERS_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view who is staying on these dates. Lodge view access is required. Refresh the page to see the latest permissions.";

/**
 * The members staying at `lodgeId` over the picked nights, or none until both
 * are set. `loadError` says why the read got no answer: a failed read used to
 * come back as an empty list, which reads as "nobody is staying" and sends the
 * officer to pick somebody else (#5347).
 */
export function useEligibleMembers(startDate: string, endDate: string, lodgeId: string | null) {
  const [members, setMembers] = useState<EligibleMember[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    setLoadError(null);
    if (!lodgeId || !startDate || !endDate || startDate > endDate) {
      setMembers([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    const url = `/api/admin/hut-leaders/eligible-members?startDate=${startDate}&endDate=${endDate}&lodgeId=${encodeURIComponent(lodgeId)}`;
    setLoading(true);

    async function load() {
      let found: EligibleMember[] = [];
      let refusal: string | null = null;
      try {
        found = await readLoadedList<EligibleMember>(
          await fetch(url),
          "members",
          ADMIN_LOAD_FAILED_ERROR,
          ELIGIBLE_MEMBERS_VIEW_FORBIDDEN_REASON,
        );
      } catch (err) {
        refusal = refusalMessageOr(err, ADMIN_LOAD_NETWORK_ERROR);
      }
      if (cancelled) return;
      setMembers(found);
      setLoadError(refusal);
      setLoading(false);
    }
    void load();

    return () => {
      cancelled = true;
    };
  }, [startDate, endDate, lodgeId]);

  return { members, loading, loadError };
}
