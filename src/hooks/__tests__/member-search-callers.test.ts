// A caller of `useDebouncedMemberSearch` states what a bare 403 says (#5347).
//
// The hook takes `viewForbiddenReason` as a required option, so the type
// checker refuses a caller that leaves it out. This reads the source to refuse
// one that passes something other than the shared Membership-view sentence,
// and to fail if a caller is added that this list has not seen (a new one is reviewed, not waved through): the member
// search endpoints are `/api/admin/members` and
// `/api/admin/family-groups/member-search`, and both need Membership view.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

function callers(): string[] {
  const listing = execFileSync("git", ["ls-files", "-z", "src"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return listing
    .split("\0")
    .filter((file) => /\.tsx?$/.test(file) && !file.includes("__tests__/") && !/\.test\.tsx?$/.test(file))
    .filter((file) => file !== "src/hooks/use-debounced-member-search.ts")
    .filter((file) => /\buseDebouncedMemberSearch\b\s*</.test(fs.readFileSync(file, "utf8")))
    .sort();
}

/** The text of each `useDebouncedMemberSearch<...>({ ... })` call's options object. */
function calls(source: string): string[] {
  const found: string[] = [];
  const pattern = /useDebouncedMemberSearch\s*<[^(]*>\s*\(\s*\{/g;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    let depth = 1;
    let index = pattern.lastIndex;
    while (depth > 0 && index < source.length) {
      const char = source[index++];
      if (char === "{") depth++;
      if (char === "}") depth--;
    }
    found.push(source.slice(pattern.lastIndex, index));
  }
  return found;
}

describe("useDebouncedMemberSearch callers (#5347)", () => {
  it("finds the six known callers, and each passes the shared Membership-view sentence", () => {
    const files = callers();

    expect(files).toEqual([
      "src/app/(admin)/admin/membership/members/[id]/_components/member-partner-link-card.tsx",
      "src/app/(admin)/admin/membership/members/[id]/_hooks/use-inherit-email-search.ts",
      "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-dependent-dialog.ts",
      "src/app/(admin)/admin/membership/members/[id]/_hooks/use-member-parent-link.ts",
      "src/components/admin/family-groups/use-family-group-member-search.ts",
      "src/components/admin/member-picker.tsx",
    ]);
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      const options = calls(source);

      expect(options.length, file).toBeGreaterThan(0);
      for (const call of options) {
        expect(call, file).toMatch(/viewForbiddenReason:\s*MEMBER_SEARCH_FORBIDDEN_REASON/);
      }
      expect(source, file).toContain(
        'MEMBER_SEARCH_FORBIDDEN_REASON } from "@/components/admin/induction-template-refusal-copy"',
      );
    }
  }, CENSUS_TIMEOUT_MS);
});
