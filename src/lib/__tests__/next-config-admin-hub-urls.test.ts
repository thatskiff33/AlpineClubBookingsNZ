import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import { describe, expect, it } from "vitest";
import type { NextConfig } from "next";
import {
  unstable_getResponseFromNextConfig,
  getRedirectUrl,
  getRewrittenUrl,
  isRewrite,
} from "next/experimental/testing/server";
import { prepareDestination } from "next/dist/shared/lib/router/utils/prepare-destination";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import { ASSET_NOT_FOUND_PATH, ASSET_NOT_FOUND_REWRITES } from "@/lib/asset-url-404";
import {
  ADMIN_PAGES,
  ADMIN_RETIRED_PAGES,
  isInexactAdminPagePath,
  retiredAdminPageSources,
} from "@/lib/admin-hubs";
import { isHubRootLanding } from "@/lib/admin-hubs/define";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { toPosix } from "../../../scripts/audit/ts-call-site-scan";
import { loadNextConfig, resolveThroughNextConfig } from "./support/next-config-routes";

// ---------------------------------------------------------------------------
// `next.config.ts` and the admin hub URLs (epic #4468, C3 #4800).
//
// The config's `redirects()` and `rewrites().beforeFiles` are generated from
// the hub registry. C4 (#4801) has moved the Website pages, C5 (#4802) the
// Finance pages, C6 (#4803) the Fees & booking rules pages, C7 (#4804) the
// Help & system pages, C8 (#4805) the Messages & email pages, C9 (#4806) the
// Members pages, C10 (#4807) the Bookings pages, C11 (#4808) the Lodge
// pages and C12 part 1 (#4809) Club settings' setup pages and its four setup
// wizards, and the switch is off, so each of those hub URLs
// redirects to its old URL and each old URL is rewritten to the moved file. The five retired pages (S1 #4796) still redirect
// in both states. All of this is run through
// Next's own pipeline (`unstable_getResponseFromNextConfig`, which calls the
// real `loadCustomRoutes()`). `admin-hubs-registry.test.ts` walks every page
// of the registry through the generated rules themselves.
// ---------------------------------------------------------------------------

const loadConfig = loadNextConfig;
const resolve = resolveThroughNextConfig;

/** The redirect's full Location, fragment included, against the page's origin. */
async function location(nextConfig: NextConfig, url: string) {
  const response = await unstable_getResponseFromNextConfig({
    url: `https://example.org${url}`,
    nextConfig,
  });
  return { status: response.status, location: getRedirectUrl(response) };
}

/**
 * Pages a "every <hub> page has moved" premise counts. A root landing
 * (`isHubRootLanding`) was born at the hub path: `moved` stays false, and
 * `buildAdminUrlRules` adds no redirect because `oldPath === hubPath`.
 */
function pagesThatMove(hub: string) {
  return ADMIN_PAGES.filter((page) => page.hub === hub && !isHubRootLanding(page));
}

/** `[name]` -> `:name`, the spelling `buildAdminUrlRules` hands to Next. */
function nextPattern(path: string): string {
  return path
    .split("/")
    .map((segment) => {
      const simple = /^\[([A-Za-z][A-Za-z0-9]*)\]$/.exec(segment);
      return simple ? `:${simple[1]}` : segment;
    })
    .join("/");
}

function dynamicSegmentCount(path: string): number {
  return path.split("/").filter((segment) => segment.startsWith("[")).length;
}

/** A concrete URL for a dynamic page, so the smoke request can match `:name`. */
function samplePath(path: string): string {
  return path.replace(/\[[^\]/]+\]/g, "sample");
}

describe("next.config.ts with the switch off", () => {
  const movedPages = () =>
    ADMIN_PAGES.filter((page) => page.moved && page.hubPath !== page.oldPath).sort(
      (a, b) =>
        dynamicSegmentCount(a.oldPath) - dynamicSegmentCount(b.oldPath) ||
        a.oldPath.localeCompare(b.oldPath),
    );

  it("redirects each moved page's hub URL, rewrites its old URL, and keeps the asset rewrites", async () => {
    const config = await loadConfig({ live: false });
    const moved = movedPages();
    // Every hub but Home and Settings has moved whole; Settings has moved its
    // setup pages and wizards (C12 part 1 #4809).
    expect(new Set(moved.map((page) => page.hub))).toEqual(
      new Set(["website", "finance", "rules", "system", "messages", "bookings", "members", "lodge-ops", "settings"]),
    );
    const retired = ADMIN_RETIRED_PAGES.flatMap(retiredAdminPageSources);
    expect(
      (await config.redirects()).map(({ source, permanent }) => ({ source, permanent })),
    ).toEqual([
      ...retired.map((source) => ({ source, permanent: false as const })),
      ...moved.map((page) => ({ source: nextPattern(page.hubPath), permanent: false as const })),
    ]);
    const rewrites = await config.rewrites();
    expect(rewrites).toEqual({
      beforeFiles: moved.map((page) => ({
        source: nextPattern(page.oldPath),
        destination: nextPattern(page.hubPath),
      })),
      afterFiles: [...ASSET_NOT_FOUND_REWRITES],
      fallback: [],
    });
  }, CENSUS_TIMEOUT_MS);

  /**
   * C4 (#4801), C5 (#4802), C6 (#4803), C7 (#4804), C8 (#4805), C9 (#4806), C10
   * (#4807), C11 (#4808) and C12 part 1 (#4809) off-state smoke. Next's config pipeline answers a
   * `beforeFiles` rewrite as 200 and a redirect as 307. The old URL is served
   * from the moved file; the hub URL redirects to the old URL.
   */
  it("serves each moved page's old URL (200) and redirects its hub URL there", async () => {
    const config = await loadConfig({ live: false });
    const moved = movedPages();
    expect(moved.length).toBeGreaterThan(0);
    for (const page of moved) {
      const oldUrl = samplePath(page.oldPath);
      const hubUrl = samplePath(page.hubPath);
      const served = await unstable_getResponseFromNextConfig({
        url: `https://example.org${oldUrl}`,
        nextConfig: config,
      });
      expect(served.status, oldUrl).toBe(200);
      expect(isRewrite(served), oldUrl).toBe(true);
      expect(new URL(getRewrittenUrl(served)!, "https://example.org").pathname).toBe(hubUrl);

      const hub = await unstable_getResponseFromNextConfig({
        url: `https://example.org${hubUrl}`,
        nextConfig: config,
      });
      expect(hub.status, hubUrl).toBe(307);
      expect(new URL(getRedirectUrl(hub)!, "https://example.org").pathname).toBe(oldUrl);
    }
  });

  it("off: the server matches a moved page's rewrite in any letter case, which is why the proxy refuses those spellings", async () => {
    // The server compiles each `beforeFiles` rewrite with `getPathMatch` and no
    // `sensitive` option (`buildCustomRoute('before_files_rewrite', item)` in
    // `next/dist/server/lib/router-utils/filesystem.js`), which path-to-regexp
    // reads as case-insensitive. (The testing util above matches its regex
    // without that flag, so it cannot show this.) The same call, on the real
    // rules: a respelled old URL reaches the moved file while the proxy and the
    // guards read the path as written. `admin-page-exact-path-proxy.test.ts`
    // proves the proxy answers it with a 404 first; here, the premise.
    const rules = ((await (await loadConfig({ live: false })).rewrites()) as {
      beforeFiles: { source: string; destination: string }[];
    }).beforeFiles;
    const serverMatch = (url: string) =>
      rules.find(({ source }) =>
        getPathMatch(source, { strict: true, removeUnnamedParams: true })(url),
      )?.destination;
    for (const [url, destination] of [
      ["/admin/Site-Style", "/admin/website/site-style"],
      ["/ADMIN/PAGE-CONTENT", "/admin/website/page-content"],
      ["/admin/Appearance/Identity", "/admin/website/appearance/identity"],
    ] as const) {
      expect(serverMatch(url), url).toBe(destination);
      expect(isInexactAdminPagePath(url), url).toBe(true);
    }
    expect(serverMatch("/admin/site-style")).toBe("/admin/website/site-style");
    expect(isInexactAdminPagePath("/admin/site-style")).toBe(false);
    // An escaped spelling matches no rule (they match the raw path), and on
    // next@16.4.3 it renders the public catch-all; it is refused anyway, as a
    // precaution against a Next that starts rendering decoded paths.
    expect(serverMatch("/admin/site%2Dstyle")).toBeUndefined();
    expect(isInexactAdminPagePath("/admin/site%2Dstyle")).toBe(true);
  });

  it.each(["/admin/dashboard", "/admin/dashboard/x1"])(
    "routes %s untouched",
    async (url) => {
      await expect(resolve(await loadConfig({ live: false }), url)).resolves.toEqual({ kind: "none" });
    },
  );

  // S1 (#4796): each retired page's old URL, with a query, through the real
  // config. A redirect in `next.config.ts` runs before the proxy (Next's
  // proxy reference, "Execution order"), so nothing is served at a retired URL
  // and its admission is the destination's.
  it.each([
    [
      "/admin/family-suggestions?q=smith",
      "https://example.org/admin/family-groups?q=smith&tab=suggestions",
    ],
    [
      "/admin/membership-cancellation?returnTo=%2Fadmin%2Fmembers",
      "https://example.org/admin/membership-cancellations?returnTo=%2Fadmin%2Fmembers&tab=settings",
    ],
    [
      // The request's own `tab` gives way to the tab that holds the page.
      "/admin/setup/cancellation?tab=requests&x=1",
      "https://example.org/admin/membership-cancellations?tab=settings&x=1",
    ],
    ["/admin/setup/booking-rules?x=1", "https://example.org/admin/bookings-setup?x=1"],
    ["/admin/setup/integrations", "https://example.org/admin/health#integration-readiness"],
  ])("redirects %s to %s, a 307 until its release is out", async (url, expected) => {
    // Not yet permanent: a browser caches a 308 with no expiry, so a rollback
    // would leave old links bouncing to tabs the old code does not have. The
    // retired redirects become 308s one release later.
    const { status, location: actual } = await location(await loadConfig({ live: false }), url);
    expect(status).toBe(307);
    const parse = (href: string) => {
      const parsed = new URL(href, "https://example.org");
      return {
        pathname: parsed.pathname,
        query: Object.fromEntries(parsed.searchParams),
        hash: parsed.hash,
      };
    };
    expect(parse(actual!)).toEqual(parse(expected));
  });

  /**
   * A fragment AND a query. The testing util cannot show this one: it appends
   * the query to the destination after its fragment (`${newUrl}?${search}` in
   * `config-testing-utils.js`). The server does not: `resolve-routes.js`
   * takes `prepareDestination`'s pathname, hash and query apart, sets `search`
   * from the query, and `router-server.js` writes `url.format` of the result as
   * the Location. Those same steps, on the real rule:
   */
  it("puts the request's query before the section's fragment, as Next's server writes it", async () => {
    const rule = (await (await loadConfig({ live: false })).redirects()).find(
      ({ source }) => source === "/admin/setup/integrations",
    )!;
    const { parsedDestination } = prepareDestination({
      appendParamsToQuery: false,
      destination: rule.destination,
      params: {},
      query: { x: "1" },
    });
    const { query, ...rest } = parsedDestination;
    const search = new URLSearchParams(query as Record<string, string>).toString();
    expect(url.format({ ...rest, search: search ? `?${search}` : "" })).toBe(
      "/admin/health?x=1#integration-readiness",
    );
  });

  it("leaves the pages the retired ones were merged into, and their neighbours, alone", async () => {
    const config = await loadConfig({ live: false });
    // Bookings Setup (C6 #4803) and System Health (C7 #4804) have moved: each
    // old URL is served from the moved file, as every moved page's is, and
    // nothing redirects it.
    await expect(resolve(config, "/admin/bookings-setup")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/rules/bookings-setup",
    });
    await expect(resolve(config, "/admin/health")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/system/health",
    });
    // Family Groups and Cancellation Requests moved in C9 (#4806), so their
    // old URLs are served from the moved files too.
    await expect(resolve(config, "/admin/family-groups")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/membership/family-groups",
    });
    await expect(resolve(config, "/admin/membership-cancellations")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/membership/membership-cancellations",
    });
    // Every Club settings page moved in C12 (#4809); the Club settings block
    // below asserts their rewrites. The dashboard is its hub's own root and
    // never moves, so it is the untouched neighbour.
    for (const url of [
      "/admin/dashboard",
      "/api/admin/family-suggestions",
      "/api/admin/membership-cancellation-settings",
    ]) {
      await expect(resolve(config, url), url).resolves.toEqual({ kind: "none" });
    }
  });
});

describe("next.config.ts as built (C18 #4815: the switch is on)", () => {
  it("is the switch-on config: old URLs redirect to hub URLs, and no admin page is rewritten", async () => {
    const built = await loadConfig();
    const on = await loadConfig({ live: true });
    expect(await built.redirects()).toEqual(await on.redirects());
    expect(await built.rewrites()).toEqual(await on.rewrites());
    const moved = ADMIN_PAGES.find((page) => page.id === "payments")!;
    await expect(resolve(built, moved.oldPath)).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: moved.hubPath,
    });
    await expect(resolve(built, moved.hubPath)).resolves.toEqual({ kind: "none" });
  });
});

describe("next.config.ts over the moved Finance hub", () => {
  // Finance moved for real in C5 (#4802); until then this block mocked the move.
  it("PREMISE: every Finance page has moved", () => {
    const finance = pagesThatMove("finance");
    expect(finance.length).toBeGreaterThan(0);
    expect(finance.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  it("off: the hub URL redirects (307) to the old URL, query kept; the old URL is rewritten to the moved file", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/finance/payments?tab=open")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/payments?tab=open",
    });
    await expect(resolve(config, "/admin/payments?tab=open")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/finance/payments?tab=open",
    });
    await expect(
      resolve(config, "/admin/xero/records/Booking/b-1"),
    ).resolves.toEqual({ kind: "rewrite", url: "/admin/finance/xero/records/Booking/b-1" });
    // Home's dashboard never moves, so an unmoved neighbour is untouched.
    await expect(resolve(config, "/admin/dashboard")).resolves.toEqual({ kind: "none" });
  });

  it("on: the old URL redirects (307) to the hub URL, query kept, and nothing is rewritten", async () => {
    const config = await loadConfig({ live: true });
    await expect(resolve(config, "/admin/payments?tab=open")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/finance/payments?tab=open",
    });
    await expect(resolve(config, "/admin/finance/payments")).resolves.toEqual({ kind: "none" });
    expect((await config.rewrites()) as { beforeFiles: unknown[] }).toMatchObject({
      beforeFiles: [],
    });
  });

  it.each([false, true])(
    "keeps the asset rewrites working and in place alongside the admin rules (live=%s)",
    async (live) => {
      const config = await loadConfig({ live });
      const rewrites = (await config.rewrites()) as { afterFiles: unknown[]; fallback: unknown[] };
      expect(rewrites.afterFiles).toEqual([...ASSET_NOT_FOUND_REWRITES]);
      expect(rewrites.fallback).toEqual([]);
      await expect(resolve(config, "/foo.png")).resolves.toEqual({
        kind: "rewrite",
        url: ASSET_NOT_FOUND_PATH,
      });
    },
  );

  it("PREMISE: the moved state really does produce rules, so the state above is not vacuous", async () => {
    const off = await loadConfig({ live: false });
    // The moved pages' own redirects, beside the retired pages'.
    const retired = new Set<string>(ADMIN_RETIRED_PAGES.flatMap(retiredAdminPageSources));
    expect((await off.redirects()).filter((rule) => !retired.has(rule.source)).length).toBeGreaterThan(0);
    const rewrites = (await off.rewrites()) as { beforeFiles: unknown[] };
    expect(rewrites.beforeFiles.length).toBeGreaterThan(0);
  });
});

describe("next.config.ts over the moved Rules hub", () => {
  // Fees & booking rules moved in C6 (#4803).
  it("PREMISE: every Fees & booking rules page has moved", () => {
    const rules = pagesThatMove("rules");
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  it("off: the fee console's hub URL redirects to its old URL, and the old URL is served from the moved file, query kept", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/rules/fees?lodgeId=l-1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/fees?lodgeId=l-1",
    });
    await expect(resolve(config, "/admin/fees?lodgeId=l-1")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/rules/fees?lodgeId=l-1",
    });
  });

  it("on: Booking Rules, merged into Bookings Setup, redirects once, straight to its hub URL", async () => {
    const config = await loadConfig({ live: true });
    await expect(resolve(config, "/admin/setup/booking-rules?x=1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/rules/bookings-setup?x=1",
    });
    await expect(resolve(config, "/admin/rules/bookings-setup")).resolves.toEqual({ kind: "none" });
  });
});

describe("next.config.ts over the moved Help & system hub", () => {
  // Help & system moved in C7 (#4804).
  it("PREMISE: every Help & system page has moved", () => {
    const system = pagesThatMove("system");
    expect(system.length).toBeGreaterThan(0);
    expect(system.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  it("off: the audit log's hub URL redirects to its old URL, and the old URL is served from the moved file, query kept", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/system/audit-log?q=b-1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/audit-log?q=b-1",
    });
    await expect(resolve(config, "/admin/audit-log?q=b-1")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/system/audit-log?q=b-1",
    });
  });

  it("on: Integrations Setup, merged into System Health, redirects once, straight to its hub URL and section", async () => {
    const config = await loadConfig({ live: true });
    const { status, location: actual } = await location(config, "/admin/setup/integrations");
    expect(status).toBe(307);
    const parsed = new URL(actual!, "https://example.org");
    expect(parsed.pathname + parsed.hash).toBe("/admin/system/health#integration-readiness");
    await expect(resolve(config, "/admin/system/health")).resolves.toEqual({ kind: "none" });
  });
});

describe("next.config.ts over the moved Messages & email hub", () => {
  // Messages & email moved in C8 (#4805).
  it("PREMISE: every Messages & email page has moved", () => {
    const messages = pagesThatMove("messages");
    expect(messages).toHaveLength(10);
    expect(messages.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  it("off: a notice's hub URL redirects to its old URL, and the old URL is served from the moved file, query kept", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/messages/notices/n-1?page=2")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/notices/n-1?page=2",
    });
    await expect(resolve(config, "/admin/notices/n-1?page=2")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/messages/notices/n-1?page=2",
    });
  });

  it("off: the new-notice page is served from its own file, and the Message Board keeps its tab and search", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/notices/new")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/messages/notices/new",
    });
    await expect(resolve(config, "/admin/messages/message-board?tab=hidden&q=ski")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/message-board?tab=hidden&q=ski",
    });
    await expect(resolve(config, "/admin/message-board?tab=hidden&q=ski")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/messages/message-board?tab=hidden&q=ski",
    });
  });

  it.each([false, true])("leaves the hub's root alone, which no page is at yet (live=%s)", async (live) => {
    await expect(resolve(await loadConfig({ live }), "/admin/messages")).resolves.toEqual({
      kind: "none",
    });
  });

  it("on: the old URL redirects once, straight to the hub URL", async () => {
    const config = await loadConfig({ live: true });
    await expect(resolve(config, "/admin/notifications")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/messages/notifications",
    });
    await expect(resolve(config, "/admin/notices/new")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/messages/notices/new",
    });
    await expect(resolve(config, "/admin/messages/notifications")).resolves.toEqual({ kind: "none" });
  });
});

describe("next.config.ts over the moved Members hub", () => {
  // Members moved in C9 (#4806). The prefix is `membership`, not `members`.
  it("PREMISE: every Members page has moved", () => {
    const members = pagesThatMove("members");
    expect(members).toHaveLength(16);
    expect(members.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  it("off: a merge's hub URL redirects to its old URL, and the old URL is served from the moved file, query kept", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/membership/members/m-1/merge?loser=m-2")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/members/m-1/merge?loser=m-2",
    });
    await expect(resolve(config, "/admin/members/m-1/merge?loser=m-2")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/membership/members/m-1/merge?loser=m-2",
    });
  });

  it("off: induction settings is served from the moved file, and a print hub URL redirects to the old URL", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/induction/settings")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/membership/induction/settings",
    });
    await expect(resolve(config, "/admin/membership/induction/i-1/print")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/induction/i-1/print",
    });
  });

  it("off: the cancellation queue keeps its tab when the old URL is rewritten", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/membership-cancellations?tab=settings")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/membership/membership-cancellations?tab=settings",
    });
  });

  it("off: the retired Members URLs redirect once to the old destination", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/family-suggestions")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/family-groups?tab=suggestions",
    });
    await expect(resolve(config, "/admin/membership-cancellation")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/membership-cancellations?tab=settings",
    });
    await expect(resolve(config, "/admin/setup/cancellation")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/membership-cancellations?tab=settings",
    });
  });

  it("on: the retired Members URLs and an old member URL redirect once, straight to the hub", async () => {
    const config = await loadConfig({ live: true });
    await expect(resolve(config, "/admin/family-suggestions")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/membership/family-groups?tab=suggestions",
    });
    await expect(resolve(config, "/admin/membership-cancellation")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/membership/membership-cancellations?tab=settings",
    });
    await expect(resolve(config, "/admin/setup/cancellation")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/membership/membership-cancellations?tab=settings",
    });
    await expect(resolve(config, "/admin/members/m-1/merge")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/membership/members/m-1/merge",
    });
    await expect(resolve(config, "/admin/membership/members/m-1/merge")).resolves.toEqual({ kind: "none" });
  });

  it.each([false, true])("leaves /api/admin/members untouched (live=%s)", async (live) => {
    await expect(resolve(await loadConfig({ live }), "/api/admin/members/m-1")).resolves.toEqual({
      kind: "none",
    });
  });
});

describe("next.config.ts over the moved Bookings hub", () => {
  // Bookings moved in C10 (#4807). The prefix is `booking-desk`, not `bookings`.
  it("PREMISE: every Bookings page has moved", () => {
    const bookings = pagesThatMove("bookings");
    // 9 until C18 (#4815) retired Booking Approvals and Booking Change Requests.
    expect(bookings).toHaveLength(7);
    expect(bookings.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  it("off: the Bookings hub URL redirects to its old URL, and the old URL is served from the moved file, query kept", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/booking-desk/bookings?status=PENDING")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/bookings?status=PENDING",
    });
    await expect(resolve(config, "/admin/bookings?status=PENDING")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/booking-desk/bookings?status=PENDING",
    });
  });

  it("off: Booking Requests keeps its tab and status, and each retired Bookings address lands on its tab in one hop", async () => {
    const config = await loadConfig({ live: false });
    await expect(
      resolve(config, "/admin/booking-desk/booking-requests?tab=approvals&status=PENDING"),
    ).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/booking-requests?tab=approvals&status=PENDING",
    });
    await expect(resolve(config, "/admin/booking-requests?tab=approvals&status=PENDING")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/booking-desk/booking-requests?tab=approvals&status=PENDING",
    });
    // C18 (#4815): each former stub's old and hub URL is redirected straight
    // to where Booking Requests is served, at its tab, never to a stub page.
    for (const [source, tab] of [
      ["/admin/booking-approvals", "approvals"],
      ["/admin/booking-desk/booking-approvals", "approvals"],
      ["/admin/booking-change-requests", "changes"],
      ["/admin/booking-desk/booking-change-requests", "changes"],
    ] as const) {
      await expect(resolve(config, `${source}?status=PENDING`), source).resolves.toEqual({
        kind: "redirect",
        status: 307,
        url: `/admin/booking-requests?status=PENDING&tab=${tab}`,
      });
    }
  });

  it("on: each retired Bookings address lands on Booking Requests' hub URL at its tab in one hop", async () => {
    const config = await loadConfig({ live: true });
    for (const [source, tab] of [
      ["/admin/booking-approvals", "approvals"],
      ["/admin/booking-desk/booking-approvals", "approvals"],
      ["/admin/booking-change-requests", "changes"],
      ["/admin/booking-desk/booking-change-requests", "changes"],
    ] as const) {
      await expect(resolve(config, `${source}?status=PENDING`), source).resolves.toEqual({
        kind: "redirect",
        status: 307,
        url: `/admin/booking-desk/booking-requests?status=PENDING&tab=${tab}`,
      });
    }
    await expect(
      resolve(config, "/admin/booking-desk/booking-requests?status=PENDING&tab=approvals"),
    ).resolves.toEqual({ kind: "none" });
  });

  it.each([false, true])("leaves the hub's root alone, which no page is at yet (live=%s)", async (live) => {
    await expect(resolve(await loadConfig({ live }), "/admin/booking-desk")).resolves.toEqual({
      kind: "none",
    });
  });

  it("on: the old URL redirects once, straight to the hub URL, and the hub URL is not rewritten", async () => {
    const config = await loadConfig({ live: true });
    await expect(resolve(config, "/admin/bookings?status=PENDING")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/booking-desk/bookings?status=PENDING",
    });
    await expect(resolve(config, "/admin/booking-desk/bookings?status=PENDING")).resolves.toEqual({
      kind: "none",
    });
  });
});

describe("next.config.ts over the moved Lodge hub (C11 #4808)", () => {
  // Every Lodge page moved under `/admin/lodge-ops`. The prefix is `lodge-ops`:
  // `/admin/lodge` is the kiosk, which moved to `/admin/lodge-ops/lodge`.
  it("PREMISE: every Lodge page has moved", () => {
    const lodge = pagesThatMove("lodge-ops");
    expect(lodge.length).toBeGreaterThan(0);
    expect(lodge.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  // Pages with a module gate, a special admission or a dynamic segment, each
  // with the query its links carry.
  const SAMPLES = [
    ["/admin/display/preview?templateId=t-1&previewLodge=lodge-a", "/admin/lodge-ops/display/preview?templateId=t-1&previewLodge=lodge-a"],
    ["/admin/lodges/lodge-1/setup", "/admin/lodge-ops/lodges/lodge-1/setup"],
    ["/admin/roster/2026-07-01/print?lodgeId=lodge-1", "/admin/lodge-ops/roster/2026-07-01/print?lodgeId=lodge-1"],
    ["/admin/roster?lodgeId=lodge-1", "/admin/lodge-ops/roster?lodgeId=lodge-1"],
    ["/admin/lockers?lodgeId=lodge-1", "/admin/lodge-ops/lockers?lodgeId=lodge-1"],
    ["/admin/rooms-beds?lodgeId=lodge-1", "/admin/lodge-ops/rooms-beds?lodgeId=lodge-1"],
    ["/admin/chores?lodgeId=lodge-1", "/admin/lodge-ops/chores?lodgeId=lodge-1"],
    ["/admin/lodge", "/admin/lodge-ops/lodge"],
    ["/admin/maintenance-reports?report=r-1", "/admin/lodge-ops/maintenance-reports?report=r-1"],
    ["/admin/food-orders", "/admin/lodge-ops/food-orders"],
  ] as const;

  it.each(SAMPLES)(
    "off: %s is served from the moved file, and its hub URL redirects (307) back, query kept",
    async (oldUrl, hubUrl) => {
      const config = await loadConfig({ live: false });
      await expect(resolve(config, hubUrl)).resolves.toEqual({ kind: "redirect", status: 307, url: oldUrl });
      await expect(resolve(config, oldUrl)).resolves.toEqual({ kind: "rewrite", url: hubUrl });
    },
  );

  it.each(SAMPLES)(
    "on: %s redirects (307) once, straight to its hub URL, query kept, and the hub URL is not rewritten",
    async (oldUrl, hubUrl) => {
      const config = await loadConfig({ live: true });
      await expect(resolve(config, oldUrl)).resolves.toEqual({ kind: "redirect", status: 307, url: hubUrl });
      await expect(resolve(config, hubUrl)).resolves.toEqual({ kind: "none" });
    },
  );

  it.each([false, true])("leaves the hub's root and the kiosk's member and API paths alone (live=%s)", async (live) => {
    const config = await loadConfig({ live });
    for (const url of ["/admin/lodge-ops", "/lodge", "/api/lodge", "/api/admin/lodge", "/api/admin/lockers"]) {
      await expect(resolve(config, url), url).resolves.toEqual({ kind: "none" });
    }
  });
});

describe("next.config.ts over the moved Club settings hub (C12 #4809)", () => {
  // Part 1 moved the setup pages and the four setup wizards, part 2 the other
  // nine pages.
  it("PREMISE: every Club settings page has moved", () => {
    const settings = pagesThatMove("settings");
    expect(settings).toHaveLength(16);
    expect(settings.filter((page) => !page.moved).map((page) => page.id)).toEqual([]);
  });

  // The nine pages of part 2, each with a query to carry.
  const PART_2 = [
    ["/admin/modules?x=1", "/admin/settings/modules?x=1"],
    ["/admin/security?x=1", "/admin/settings/security?x=1"],
    ["/admin/access-roles?x=1", "/admin/settings/access-roles?x=1"],
    ["/admin/privacy-retention?x=1", "/admin/settings/privacy-retention?x=1"],
    ["/admin/club-time?x=1", "/admin/settings/club-time?x=1"],
    ["/admin/club-format?x=1", "/admin/settings/club-format?x=1"],
    ["/admin/environment?x=1", "/admin/settings/environment?x=1"],
    ["/admin/config-transfer?x=1", "/admin/settings/config-transfer?x=1"],
    ["/admin/integrations?x=1", "/admin/settings/integrations?x=1"],
  ] as const;

  it("PREMISE: the sample is the nine pages part 2 moved, at their registry paths", () => {
    const part1 = ["setup", "setup-finance", "setup-foundations", "stripe-setup", "google-setup", "alpine-server-setup", "video-meetings-setup"];
    expect(
      pagesThatMove("settings")
        .filter((page) => !part1.includes(page.id))
        .map((page) => [`${page.oldPath}?x=1`, `${page.hubPath}?x=1`]),
    ).toEqual(PART_2);
  });

  it.each(PART_2)(
    "off: %s is served from the moved file, and its hub URL redirects (307) back, query kept",
    async (oldUrl, hubUrl) => {
      const config = await loadConfig({ live: false });
      await expect(resolve(config, hubUrl)).resolves.toEqual({ kind: "redirect", status: 307, url: oldUrl });
      await expect(resolve(config, oldUrl)).resolves.toEqual({ kind: "rewrite", url: hubUrl });
    },
  );

  it.each(PART_2)(
    "on: %s redirects (307) once, straight to its hub URL, query kept, and the hub URL is not rewritten",
    async (oldUrl, hubUrl) => {
      const config = await loadConfig({ live: true });
      await expect(resolve(config, oldUrl)).resolves.toEqual({ kind: "redirect", status: 307, url: hubUrl });
      await expect(resolve(config, hubUrl)).resolves.toEqual({ kind: "none" });
    },
  );

  it("off: Google sign-in setup's hub URL redirects (307) to its old URL with the verify query, and the old URL is served from the moved file", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/settings/google/setup?googleVerified=1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/google/setup?googleVerified=1",
    });
    await expect(resolve(config, "/admin/google/setup?googleVerified=1")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/settings/google/setup?googleVerified=1",
    });
  });

  it("off: Finance Setup's hub URL redirects to its old URL, query kept, and the old URL is served from the moved file", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/settings/setup/finance?x=1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/setup/finance?x=1",
    });
    await expect(resolve(config, "/admin/setup/finance?x=1")).resolves.toEqual({
      kind: "rewrite",
      url: "/admin/settings/setup/finance?x=1",
    });
  });

  it("off: the retired setup URLs each redirect once to the destination they already use, and nothing is served beneath the moved setup at their names", async () => {
    const config = await loadConfig({ live: false });
    await expect(resolve(config, "/admin/setup/booking-rules?x=1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/bookings-setup?x=1",
    });
    await expect(resolve(config, "/admin/setup/cancellation")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/membership-cancellations?tab=settings",
    });
    const { status, location: actual } = await location(config, "/admin/setup/integrations");
    expect(status).toBe(307);
    expect(actual).toBe("https://example.org/admin/health#integration-readiness");
    for (const name of ["booking-rules", "cancellation", "integrations"]) {
      const hubSide = `/admin/settings/setup/${name}`;
      await expect(resolve(config, hubSide), hubSide).resolves.toEqual({ kind: "none" });
    }
  });

  it("on: Google sign-in setup's old URL redirects once to its hub URL, verify query kept, and the hub URL is not rewritten", async () => {
    const config = await loadConfig({ live: true });
    await expect(resolve(config, "/admin/google/setup?googleVerifyError=1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/settings/google/setup?googleVerifyError=1",
    });
    await expect(resolve(config, "/admin/settings/google/setup")).resolves.toEqual({ kind: "none" });
  });

  it.each([false, true])("leaves the hub's root and the setup and integrations APIs alone (live=%s)", async (live) => {
    const config = await loadConfig({ live });
    for (const url of ["/admin/settings", "/api/admin/setup", "/api/admin/integrations"]) {
      await expect(resolve(config, url), url).resolves.toEqual({ kind: "none" });
    }
  });
});

// ---------------------------------------------------------------------------
// Next's config loader can load the registry: it does not apply the tsconfig
// `@/` alias, and a `server-only` module throws outside a server bundle. So
// every module `next.config.ts` reaches through a relative import must use only
// relative imports and packages, and none may be `server-only`. (A real
// `loadConfig()` of this config was also run when C3 landed; the result is in
// the PR.)
// ---------------------------------------------------------------------------

describe("next.config.ts's own import graph", () => {
  const ROOT = process.cwd();
  /** `import … from "x"`, `export … from "x"`, `import "x"`; not `import type`. */
  const IMPORT = /^\s*(import|export)\s+(type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/gm;

  function resolveRelative(fromFile: string, specifier: string): string {
    const base = path.resolve(path.dirname(fromFile), specifier);
    for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), base]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    throw new Error(`cannot resolve ${specifier} from ${fromFile}`);
  }

  function walk() {
    const seen = new Set<string>();
    const packages = new Set<string>();
    const queue = [path.join(ROOT, "next.config.ts")];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const match of fs.readFileSync(file, "utf8").matchAll(IMPORT)) {
        if (match[2]) continue; // type-only: erased, never loaded
        const specifier = match[3]!;
        if (specifier.startsWith(".")) queue.push(resolveRelative(file, specifier));
        else packages.add(specifier);
      }
    }
    return { files: [...seen].map((file) => toPosix(path.relative(ROOT, file))).sort(), packages };
  }

  it("reaches the hub registry", () => {
    const { files } = walk();
    expect(files).toContain("src/lib/admin-hubs/index.ts");
    expect(files).toContain("src/lib/admin-hubs/release.ts");
    expect(files).toContain("src/lib/admin-hubs/hubs/finance.ts");
  });

  it("loads no aliased and no server-only module, only packages the loader can resolve", () => {
    const { packages } = walk();
    expect([...packages].filter((specifier) => specifier.startsWith("@/"))).toEqual([]);
    expect(packages.has("server-only")).toBe(false);
    // `next` itself is imported for its types only.
    expect([...packages].sort()).toEqual(["@sentry/nextjs/config", "node:crypto"]);
  });
});
