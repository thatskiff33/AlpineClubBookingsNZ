import { describe, expect, it } from "vitest";

import {
  ADMIN_RETIRED_PAGES,
  getAdminPage,
  resolveAdminHref,
  retiredAdminPageSources,
} from "@/lib/admin-hubs";
import { loadNextConfig, resolveThroughNextConfig } from "./support/next-config-routes";

// The former Membership & Joining Fees page became the Joining and Annual
// sections of the consolidated fee console (#1933). Its page only forwarded
// there; C18 (#4815) retired it into an exact redirect in `next.config.ts`,
// from its old URL and from the hub URL it had, so a bookmark or an
// already-sent link reaches the fee console in one hop in either switch state.
const SOURCES = ["/admin/fee-configuration", "/admin/rules/fee-configuration"];

describe("the retired Fee Configuration addresses", () => {
  it("are one retired page, merged into the fee console", () => {
    const retired = ADMIN_RETIRED_PAGES.find((entry) => entry.oldPath === SOURCES[0]);
    expect(retired?.mergedInto).toBe("fees");
    expect(retiredAdminPageSources(retired!)).toEqual(SOURCES);
  });

  it.each([false, true])(
    "each answer 307 to where the fee console is served, query kept, with no second redirect (live=%s)",
    async (live) => {
      const config = await loadNextConfig({ live });
      const served = resolveAdminHref(getAdminPage("fees"), live);
      expect(served).toBe(live ? "/admin/rules/fees" : "/admin/fees");
      for (const source of SOURCES) {
        await expect(resolveThroughNextConfig(config, `${source}?lodgeId=l1`), source).resolves.toEqual({
          kind: "redirect",
          status: 307,
          url: `${served}?lodgeId=l1`,
        });
      }
      // Served there: rewritten to the moved file while off, untouched once on.
      const landed = await resolveThroughNextConfig(config, `${served}?lodgeId=l1`);
      expect(landed.kind).toBe(live ? "none" : "rewrite");
    },
  );
});
