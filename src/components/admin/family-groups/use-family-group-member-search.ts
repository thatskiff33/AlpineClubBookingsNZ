"use client";

import { useMemo } from "react";
import { MEMBER_SEARCH_FORBIDDEN_REASON } from "@/components/admin/induction-template-refusal-copy";
import { useDebouncedMemberSearch } from "@/hooks/use-debounced-member-search";
import type { MemberIdentityOption } from "@/lib/admin-family-group-ui-helpers";

/**
 * The family group editor's member lookup (#2568, #5347): the family-group
 * lookup rather than the members admin search, because every row carries the
 * calculated age needed to link the right person and no date of birth. Its own
 * filters cover active and non-archived members and the ten-row cap, so no
 * `active` or `pageSize` parameters are sent. Members already chosen are left
 * out, and a refused search comes back as `searchError` for the editor to show
 * rather than reading as no matches.
 */
export function useFamilyGroupMemberSearch(query: string, selectedMembers: MemberIdentityOption[]) {
  const {
    results: rawSearchResults,
    searching,
    error: searchError,
  } = useDebouncedMemberSearch<MemberIdentityOption>({
    query,
    endpoint: "/api/admin/family-groups/member-search",
    viewForbiddenReason: MEMBER_SEARCH_FORBIDDEN_REASON,
  });
  const searchResults = useMemo(() => {
    const selectedIds = new Set(selectedMembers.map((member) => member.id));
    return rawSearchResults
      .filter((member) => !selectedIds.has(member.id))
      .map((member) => ({
        id: member.id,
        firstName: member.firstName,
        lastName: member.lastName,
        email: member.email,
        ageLabel: member.ageLabel,
      }));
  }, [rawSearchResults, selectedMembers]);
  return { searchResults, searching, searchError };
}
