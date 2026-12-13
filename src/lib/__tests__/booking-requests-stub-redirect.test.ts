import { describe, expect, it, vi } from "vitest";

import {
  ADMIN_RETIRED_PAGES,
  adminHref,
  getAdminPage,
  resolveAdminHref,
  retiredAdminPageSources,
} from "@/lib/admin-hubs";
import { buildBookingRequestsHref } from "@/lib/admin-booking-requests-path";
import { loadNextConfig, resolveThroughNextConfig } from "./support/next-config-routes";

// Booking Approvals and Booking Change Requests were pages that only forwarded
// to a tab of Booking Requests (C10 #4807). C18 (#4815) retired them into
// exact redirects in `next.config.ts`, from each old URL and from the hub URL
// each had, so a bookmark or an already-sent link lands on its tab in one hop
// in either switch state. In-app links open Booking Requests directly
// (`buildBookingRequestsHref`).
const RETIRED = [
  { tab: "approvals", sources: ["/admin/booking-approvals", "/admin/booking-desk/booking-approvals"] },
  {
    tab: "changes",
    sources: ["/admin/booking-change-requests", "/admin/booking-desk/booking-change-requests"],
  },
] as const;

describe("the retired Booking Approvals and Booking Change Requests addresses", () => {
  it("are two retired pages, each merged into its Booking Requests tab", () => {
    for (const { tab, sources } of RETIRED) {
      const retired = ADMIN_RETIRED_PAGES.find((entry) => entry.oldPath === sources[0]);
      expect(retired?.mergedInto, sources[0]).toBe("booking-requests");
      expect(retired?.tab, sources[0]).toBe(tab);
      expect(retiredAdminPageSources(retired!)).toEqual(sources);
    }
  });

  it.each([false, true])(
    "each answer 307 to its tab, the tab winning over the link's, other query kept, with no second redirect (live=%s)",
    async (live) => {
      const config = await loadNextConfig({ live });
      const served = resolveAdminHref(getAdminPage("booking-requests"), live);
      expect(served).toBe(live ? "/admin/booking-desk/booking-requests" : "/admin/booking-requests");
      for (const { tab, sources } of RETIRED) {
        for (const source of sources) {
          // A conflicting `tab` gives way; the record and filter survive.
          await expect(
            resolveThroughNextConfig(config, `${source}?tab=public&status=PENDING&bookingId=bk_1`),
            source,
          ).resolves.toEqual({
            kind: "redirect",
            status: 307,
            url: `${served}?tab=${tab}&status=PENDING&bookingId=bk_1`,
          });
          // A bare old link still names its tab, so the page does not pick
          // the first tab with work instead (#4969).
          await expect(resolveThroughNextConfig(config, source), source).resolves.toEqual({
            kind: "redirect",
            status: 307,
            url: `${served}?tab=${tab}`,
          });
        }
        const landed = await resolveThroughNextConfig(config, `${served}?tab=${tab}`);
        expect(landed.kind).toBe(live ? "none" : "rewrite");
      }
    },
  );
});

describe("buildBookingRequestsHref", () => {
  it("names the tab and keeps the request's other parameters", () => {
    const params = { status: "PENDING", bookingId: "bk_1" };
    expect(buildBookingRequestsHref("approvals", params)).toBe(
      `${adminHref("booking-requests")}?tab=approvals&status=PENDING&bookingId=bk_1`,
    );
    expect(buildBookingRequestsHref("changes", { requestId: "request-1", tab: "approvals" })).toBe(
      `${adminHref("booking-requests")}?tab=changes&requestId=request-1`,
    );
  });

  it.each([false, true])(
    "starts from the registry address in both switch states (live=%s)",
    async (live) => {
      vi.resetModules();
      vi.doMock("@/lib/admin-hubs/release", () => ({ ADMIN_HUBS_LIVE: live }));
      const { buildBookingRequestsHref: build } = await import("@/lib/admin-booking-requests-path");
      const { adminHref: href } = await import("@/lib/admin-hubs");
      const built = build("approvals", {
        status: "PENDING",
        ignored: undefined,
        tab: "nope",
        list: ["a", "b"],
      });
      expect(built).toBe(
        `${href("booking-requests")}?tab=approvals&status=PENDING&list=a&list=b`,
      );
      expect(href("booking-requests")).toBe(
        live ? "/admin/booking-desk/booking-requests" : "/admin/booking-requests",
      );
      vi.doUnmock("@/lib/admin-hubs/release");
    },
  );
});
