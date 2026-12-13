import { describe, expect, it } from "vitest";

import {
  ADMIN_RETIRED_PAGES,
  getAdminPage,
  resolveAdminHref,
  retiredAdminPageSources,
} from "@/lib/admin-hubs";
import { loadNextConfig, resolveThroughNextConfig } from "./support/next-config-routes";

// LTV-035 (hoppers99/AlpineClubBookingsNZ#81): the per-lodge display settings
// card moved out of /admin/display/settings into each lodge's configuration
// page, so it edits the lodge being viewed rather than the club default lodge.
// The old address goes to the surviving Lobby Display surface, Display Devices
// (fork issue hoppers99/AlpineClubBookingsNZ#109 moved it to
// /admin/display/devices). C11 part 1 (#4808) moved both under
// /admin/lodge-ops; C18 (#4815) retired the forwarding page into an exact
// redirect from both addresses, one hop in either switch state.
const SOURCES = ["/admin/display/settings", "/admin/lodge-ops/display/settings"];

describe("the retired Display Settings addresses (LTV-035)", () => {
  it("are one retired page, merged into Display Devices", () => {
    const retired = ADMIN_RETIRED_PAGES.find((entry) => entry.oldPath === SOURCES[0]);
    expect(retired?.mergedInto).toBe("display-devices");
    expect(retiredAdminPageSources(retired!)).toEqual(SOURCES);
  });

  it.each([false, true])(
    "each answer 307 to where Display Devices is served, query kept, with no second redirect (live=%s)",
    async (live) => {
      const config = await loadNextConfig({ live });
      const served = resolveAdminHref(getAdminPage("display-devices"), live);
      expect(served).toBe(live ? "/admin/lodge-ops/display/devices" : "/admin/display/devices");
      for (const source of SOURCES) {
        await expect(resolveThroughNextConfig(config, `${source}?x=1`), source).resolves.toEqual({
          kind: "redirect",
          status: 307,
          url: `${served}?x=1`,
        });
      }
      const landed = await resolveThroughNextConfig(config, `${served}?x=1`);
      expect(landed.kind).toBe(live ? "none" : "rewrite");
    },
  );
});
