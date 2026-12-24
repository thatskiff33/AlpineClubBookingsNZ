"use client";

import { useEffect, useState } from "react";
import { readMemberSearch } from "@/hooks/member-search-refusal";
import { refusalMessageOr } from "@/lib/api-error-message";

export type MemberBasic = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  ageTier?: string;
  active?: boolean;
  archivedAt?: string | null;
};

const SUGGESTIONS_FALLBACK = "Search for the duplicate by name instead.";

/**
 * Members who share the master's last name, offered as possible duplicates. A
 * refused search is returned as `suggestionsError`, because no suggestions would
 * otherwise read as no duplicates (#5347).
 */
export function useDuplicateSuggestions(masterId: string, lastName: string | undefined) {
  const [suggestions, setSuggestions] = useState<MemberBasic[]>([]);
  const [suggestionsError, setSuggestionsError] = useState("");

  useEffect(() => {
    if (!lastName) return;
    let cancelled = false;
    (async () => {
      const qs = new URLSearchParams({ q: lastName, pageSize: "8", active: "true" });
      try {
        const data = await readMemberSearch(await fetch(`/api/admin/members?${qs.toString()}`), SUGGESTIONS_FALLBACK);
        if (cancelled) return;
        const members = (data.members ?? []) as MemberBasic[];
        setSuggestions(members.filter((m) => m.id !== masterId));
        setSuggestionsError("");
      } catch (err) {
        if (!cancelled) setSuggestionsError(refusalMessageOr(err, SUGGESTIONS_FALLBACK));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lastName, masterId]);

  return { suggestions, suggestionsError };
}
