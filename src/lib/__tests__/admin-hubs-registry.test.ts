import ts from "typescript";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { NextConfig } from "next";
import {
  unstable_getResponseFromNextConfig,
  getRedirectUrl,
  getRewrittenUrl,
  isRewrite,
} from "next/experimental/testing/server";
import {
  ADMIN_PERMISSION_AREAS,
  ADMIN_ROUTE_MAP,
  ADMIN_PERMISSION_LEVELS,
  canOpenAdminPath,
  getAdminRouteRequirement,
  isAnyAdminAdmissionPath,
  isConsolidatedFeesPath,
  isRoomsBedsPath,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import {
  FEATURE_ROUTE_RULES,
  getRequiredFeaturesForPath,
} from "@/config/feature-routes";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { getVisibleAdminNavSections } from "@/components/admin-sidebar";
import { requireCalendarDate } from "@/lib/club-time";
import {
  adminPageFiles,
  toRawPathname,
  toResolverPathname,
  toRepoRelative,
} from "@/lib/__tests__/helpers/admin-route-enumeration";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import {
  ADMIN_HUBS,
  ADMIN_PAGES,
  ADMIN_RETIRED_PAGES,
  adminAnchorHref,
  adminHref,
  adminPageRoutePath,
  adminTabHref,
  buildAdminUrlRules,
  getAdminPage,
  isInexactAdminPagePath,
  parseAdminPageTab,
  resolveAdminHref,
  retiredAdminPageSources,
  type AdminUrlRules,
} from "@/lib/admin-hubs";
import {
  hubRoot,
  isAdminMenuDestination,
  isHubRootLanding,
  pathCovers,
  type AdminHubPage,
  type AdminRetiredPage,
} from "@/lib/admin-hubs/define";
import {
  ADMIN_PAGE_ADMISSION_PATHS,
  adminHubOwnedPaths,
} from "@/lib/admin-hubs/security-map";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { BANK_REFUND_VOIDS_ANCHOR } from "@/components/admin/bank-refund-voids-to-answer-panel";
import { BOOKING_REQUESTS_TABS } from "@/lib/admin-booking-requests-path";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

// ---------------------------------------------------------------------------
// The admin hub registry (epic #4468, C1 #4798).
//
// Every fact the registry records is checked here against what the code
// answers for the same path: the page tree on disk, `getAdminRouteRequirement`,
// `canOpenAdminPath`, `getRequiredFeaturesForPath` and the sidebar. Since C2
// (#4799) the page half of those answers is GENERATED from this registry, so
// for the map they now prove the generator reads each entry as it says; the
// independent statement of what each page must answer is the frozen oracle in
// `admin-hub-route-parity.test.ts` and the page pin in
// `admin-route-area-matrix.test.ts`. The page list and its resolver pathnames
// come from the shared enumeration, so this suite measures the tree exactly as
// the route-map drift guard does (`INV-SSOT-004`).
// ---------------------------------------------------------------------------

/** On-disk page path (`[id]` kept) -> the pathname the resolvers see (`x123`). */
const RESOLVER_PATH_BY_PAGE = new Map(
  adminPageFiles.map((file) => [toRawPathname(file), toResolverPathname(file)]),
);
const PAGE_FILE_BY_PATH = new Map(
  adminPageFiles.map((file) => [toRawPathname(file), toRepoRelative(file)]),
);
const ON_DISK_PAGE_PATHS = [...RESOLVER_PATH_BY_PAGE.keys()].sort();

/** A concrete URL for a registry path: every `[name]` filled with `x123`. */
function concrete(registryPath: string): string {
  return registryPath.replace(/\[[^\]/]+\]/g, "x123");
}

/**
 * Where a page's `page.tsx` lives: its hub path once it has moved, its old path
 * until then. The registry's own answer (C3 #4800), which `revalidateAdminPage`
 * also uses, so this census checks the one definition against the disk.
 */
const diskPath = adminPageRoutePath;

/**
 * The pathname the resolvers are asked about. It is always the OLD path, moved
 * or not: the off-state rewrite keeps the proxy and the layout guard seeing it.
 * (C2 generates the map for the hub path too; the parity census proves the two
 * answer alike.) `concrete` uses the shared enumeration's placeholder, which a
 * test below pins.
 */
function resolverPath(page: AdminHubPage): string {
  return concrete(page.oldPath);
}

/**
 * The registry against a page list from disk: every page on disk registered
 * once, at the path where its file now lives, and no entry without a file.
 * A function of its inputs so a synthetic tree can drive it.
 */
function diskCensus(
  pages: readonly AdminHubPage[],
  onDisk: readonly string[],
): string[] {
  const counts = new Map<string, number>();
  for (const page of pages) {
    counts.set(diskPath(page), (counts.get(diskPath(page)) ?? 0) + 1);
  }
  const disk = new Set(onDisk);
  const missing = onDisk
    .filter((p) => !counts.has(p))
    .map((p) => `${PAGE_FILE_BY_PATH.get(p) ?? p} (${p}) has no registry entry`);
  const duplicated = [...counts]
    .filter(([, count]) => count > 1)
    .map(([p, count]) => `${p} is registered ${count} times`);
  const stale = pages
    .filter((page) => !disk.has(diskPath(page)))
    .map(
      (page) =>
        `${page.id} is ${page.moved ? "moved" : "not moved"}, but no page.tsx serves ${diskPath(page)}`,
    );
  return [...missing, ...duplicated, ...stale];
}

function nestsEitherWay(a: string, b: string): boolean {
  return pathCovers(a, b) || pathCovers(b, a);
}

const APPROVED_HUBS = [
  ["dashboard", "Home"],
  ["bookings", "Bookings"],
  ["rules", "Fees & booking rules"],
  ["finance", "Finance"],
  ["members", "Members"],
  ["lodge-ops", "Lodge"],
  ["website", "Website"],
  ["messages", "Messages & email"],
  ["system", "Help & system"],
  ["settings", "Club settings"],
] as const;

describe("the hubs", () => {
  it("are the ten the owner approved on #4468, in order", () => {
    expect(ADMIN_HUBS.map((hub) => [hub.key, hub.label])).toEqual(APPROVED_HUBS);
  });

  it("have unique keys and prefixes, and no prefix nests inside another", () => {
    const keys = ADMIN_HUBS.map((hub) => hub.key);
    expect(new Set(keys).size).toBe(keys.length);
    const roots = ADMIN_HUBS.map((hub) => hubRoot(hub.prefix));
    for (const [i, a] of roots.entries()) {
      for (const b of roots.slice(i + 1)) {
        expect(nestsEitherWay(a, b), `${a} and ${b}`).toBe(false);
      }
    }
    for (const hub of ADMIN_HUBS) {
      expect(hub.prefix, hub.key).toMatch(/^[a-z][a-z0-9-]*$/);
    }
  });
});

describe("every admin page is registered exactly once", () => {
  it("finds the page tree", () => {
    // A broken walk must not make the census below pass vacuously.
    expect(ON_DISK_PAGE_PATHS.length).toBeGreaterThan(100);
  });

  it("registers each page directory on disk once, and nothing that is not on disk", () => {
    expect(diskCensus(ADMIN_PAGES, ON_DISK_PAGE_PATHS)).toEqual([]);
  });

  it("expects a moved page at its hub path, not its old path", () => {
    // A page that has not moved yet, played against a synthetic tree. Club
    // settings moved whole in C12 part 2 (#4809) and only the dashboard hub
    // is left, so the specimen is a synthetic unmoved copy of a Settings page
    // and the tree before its move is built from today's.
    const unmovedPages = ADMIN_PAGES.map((page) =>
      page.id === "modules" ? { ...page, moved: false } : page,
    );
    const specimen = getAdminPage("modules");
    expect(specimen.moved).toBe(true);
    const beforeMove = ON_DISK_PAGE_PATHS.filter((p) => p !== specimen.hubPath).concat(
      specimen.oldPath,
    );

    expect(diskCensus(unmovedPages, beforeMove)).toEqual([]);
    // Flagged moved, but the file never left: the hub path is missing and the
    // old path is unregistered.
    expect(diskCensus(ADMIN_PAGES, beforeMove)).toEqual([
      `${specimen.oldPath} (${specimen.oldPath}) has no registry entry`,
      `modules is moved, but no page.tsx serves ${specimen.hubPath}`,
    ]);
    // Moved on disk, but the registry was not told.
    expect(diskCensus(unmovedPages, ON_DISK_PAGE_PATHS)).toEqual([
      `${PAGE_FILE_BY_PATH.get(specimen.hubPath)} (${specimen.hubPath}) has no registry entry`,
      `modules is not moved, but no page.tsx serves ${specimen.oldPath}`,
    ]);
  });

  it("asks the resolvers about each unmoved page exactly as the shared enumeration does", () => {
    // `resolverPath` fills dynamic segments itself so it still works after a
    // move; this pins its placeholder to the enumeration's (INV-SSOT-004).
    const drift = ADMIN_PAGES.filter((page) => !page.moved)
      .filter((page) => RESOLVER_PATH_BY_PAGE.get(page.oldPath) !== resolverPath(page))
      .map((page) => page.id);
    expect(drift).toEqual([]);
  });
});

describe("ids and paths are unique", () => {
  const unique = (values: string[]) =>
    values.filter((value, index) => values.indexOf(value) !== index);

  it("has unique ids, old paths and hub paths", () => {
    expect(unique(ADMIN_PAGES.map((page) => page.id))).toEqual([]);
    expect(unique(ADMIN_PAGES.map((page) => page.oldPath))).toEqual([]);
    expect(unique(ADMIN_PAGES.map((page) => page.hubPath))).toEqual([]);
  });

  it("never gives one page's hub path as another page's old path", () => {
    // A hub path equal to someone else's old path is a redirect chain waiting
    // for the first move.
    const collisions = ADMIN_PAGES.flatMap((page) =>
      ADMIN_PAGES.filter(
        (other) => other !== page && other.oldPath === page.hubPath,
      ).map((other) => `${page.id}'s hub path is ${other.id}'s old path`),
    );
    expect(collisions).toEqual([]);
  });
});

describe("each entry's admission is what today's code gives its old path", () => {
  it("records the route map's area, at view", () => {
    const drift = ADMIN_PAGES.flatMap((page) => {
      const requirement = getAdminRouteRequirement(resolverPath(page), "GET");
      return requirement?.area === page.area && requirement.level === "view"
        ? []
        : [`${page.id}: registry ${page.area}, route map ${JSON.stringify(requirement)}`];
    });
    expect(drift).toEqual([]);
  });

  it("records canOpenAdminPath's special rules, in its order", () => {
    const drift = ADMIN_PAGES.flatMap((page) => {
      const probe = resolverPath(page);
      const expected = isAnyAdminAdmissionPath(probe)
        ? "any-admin"
        : isConsolidatedFeesPath(probe)
          ? "fees-or"
          : isRoomsBedsPath(probe)
            ? "rooms-beds-or"
            : "area";
      return expected === page.admission
        ? []
        : [`${page.id}: registry ${page.admission}, canOpenAdminPath ${expected}`];
    });
    expect(drift).toEqual([]);
  });

  /**
   * The recorded (area, admission) pair must reproduce `canOpenAdminPath` for
   * EVERY permission grid — all 3^7 — not just the seeded roles. This is what C2
   * will generate the map from, so it is checked as behaviour, not as labels.
   */
  it("reproduces canOpenAdminPath for every permission grid", () => {
    const grids: AdminPermissionMatrix[] = ADMIN_PERMISSION_AREAS.reduce<
      AdminPermissionMatrix[]
    >(
      (acc, area) =>
        acc.flatMap((partial) =>
          ADMIN_PERMISSION_LEVELS.map((level) => ({ ...partial, [area.key]: level })),
        ),
      [{} as AdminPermissionMatrix],
    );
    expect(grids).toHaveLength(3 ** ADMIN_PERMISSION_AREAS.length);

    const admits = (page: AdminHubPage, grid: AdminPermissionMatrix) => {
      switch (page.admission) {
        case "any-admin":
          return ADMIN_PERMISSION_AREAS.some((area) => grid[area.key] !== "none");
        case "fees-or":
          return grid.bookings !== "none" || grid.finance !== "none";
        case "rooms-beds-or":
          return grid.lodge !== "none" || grid.bookings !== "none";
        case "area":
          return grid[page.area] !== "none";
      }
    };

    const drift: string[] = [];
    for (const page of ADMIN_PAGES) {
      // A hub root admits when a page of that hub would open on its own
      // area. Any-admin pages, finance pages filed under another hub, and
      // the fee console or Rooms & Beds OR admission do not open it. The
      // hub menu tests that rule.
      if (isHubRootLanding(page)) continue;
      const probe = resolverPath(page);
      for (const grid of grids) {
        const actual = canOpenAdminPath(
          { canLogin: true, accessRoles: [], adminPermissionMatrix: grid },
          probe,
        );
        if (actual !== admits(page, grid)) {
          drift.push(`${page.id} with ${JSON.stringify(grid)}: canOpenAdminPath ${actual}`);
          break;
        }
      }
    }
    expect(drift).toEqual([]);
  }, 30_000);

  it("records every module flag the path needs today", () => {
    const drift = ADMIN_PAGES.flatMap((page) => {
      const expected = getRequiredFeaturesForPath(resolverPath(page)).sort();
      const recorded = [...page.flags].sort();
      return JSON.stringify(expected) === JSON.stringify(recorded)
        ? []
        : [`${page.id}: registry [${recorded}], feature routes [${expected}]`];
    });
    expect(drift).toEqual([]);
  });

  it("marks fullAdminOnly exactly where the sidebar hides a page from non-Full-Admins", () => {
    const allOn = Object.fromEntries(
      MODULE_KEYS.map((key) => [key, true]),
    ) as FeatureFlags;
    const fullGrid = Object.fromEntries(
      ADMIN_PERMISSION_AREAS.map((area) => [area.key, "edit"]),
    ) as AdminPermissionMatrix;
    const day = requireCalendarDate("2026-07-01");
    const hrefs = (isFullAdmin: boolean) =>
      new Set(
        getVisibleAdminNavSections(day, allOn, fullGrid, isFullAdmin).flatMap(
          (section) => section.items.map((item) => item.href.split(/[?#]/)[0]),
        ),
      );
    const forEveryone = hrefs(false);
    const fullAdminOnly = [...hrefs(true)].filter((href) => !forEveryone.has(href));

    expect(fullAdminOnly.length).toBeGreaterThan(0);
    expect(
      ADMIN_PAGES.filter((page) => page.fullAdminOnly)
        // The sidebar links each page where `adminHref` does under the switch.
        .map((page) => resolveAdminHref(page, ADMIN_HUBS_LIVE))
        .sort(),
    ).toEqual(fullAdminOnly.sort());
  });

  it("does not hand-set fullAdminOnly on a sidebar link", () => {
    // The visibility test above still passes if a second flag is written beside
    // `adminLink` and then ignored. The sidebar may name `fullAdminOnly` only
    // as a property read off the registry (`page.fullAdminOnly`,
    // `?.fullAdminOnly`). A field (`fullAdminOnly:` / `fullAdminOnly?:`), a
    // shorthand property, an assignment, or a computed key (`["fullAdminOnly"]`)
    // is a second definition. So is a quoted list of the flagged pages' paths
    // (`FULL_ADMIN_HREFS`), which never has to say the flag's name. The lookup
    // map is every registered page: menu destinations alone would drop the
    // flag the day a flagged page stopped being one.
    const source = stripComments(
      fs.readFileSync(path.join(process.cwd(), "src/components/admin-sidebar.tsx"), "utf8"),
    );
    const mentions = [...source.matchAll(/\bfullAdminOnly\b/g)];
    expect(mentions.length).toBeGreaterThan(0);
    const handSet = mentions.flatMap((match) => {
      const at = match.index ?? 0;
      const propertyRead = source[at - 1] === ".";
      const defined = /^\s*[=:]/.test(source.slice(at + match[0].length));
      return propertyRead && !defined
        ? []
        : [source.slice(Math.max(0, at - 24), at + match[0].length + 16).replace(/\s+/g, " ")];
    });
    expect(handSet).toEqual([]);

    const flaggedHrefs = ADMIN_PAGES.filter((page) => page.fullAdminOnly).flatMap((page) => [
      page.oldPath,
      page.hubPath,
    ]);
    const listed = flaggedHrefs.filter(
      (href) =>
        source.includes(`"${href}"`) || source.includes(`'${href}'`) || source.includes("`" + href + "`"),
    );
    expect(listed).toEqual([]);
    expect(source).toMatch(/ADMIN_PAGES\.map\(\(page\) => \[page\.oldPath, page\]\)/);
    expect(source).not.toMatch(/ADMIN_MENU_DESTINATIONS\.map\(\(\{ page \}\) => \[page\.oldPath, page\]\)/);
  });
});

interface PrefixCensusSources {
  /** Every prefix in today's route map (`ADMIN_ROUTE_MAP`). */
  readonly routeMapPrefixes: readonly string[];
  /** Every module-gated path, labelled. */
  readonly gatedPaths: ReadonlyArray<{ readonly path: string; readonly label: string }>;
  /** The paths `canOpenAdminPath` admits by a special rule. */
  readonly specialPaths: readonly string[];
  /** Every `page.tsx` on disk. */
  readonly pagePaths: readonly string[];
}

const TODAYS_SOURCES: PrefixCensusSources = {
  routeMapPrefixes: ADMIN_ROUTE_MAP.map(({ prefix }) => prefix),
  gatedPaths: FEATURE_ROUTE_RULES.flatMap((rule) => [
    ...(rule.prefixes ?? []).map((p) => ({ path: p, label: `${rule.flag} prefix` })),
    ...(rule.exemptPaths ?? []).map((p) => ({ path: p, label: `${rule.flag} exemption` })),
  ]),
  specialPaths: Object.values(ADMIN_PAGE_ADMISSION_PATHS).flat(),
  pagePaths: ON_DISK_PAGE_PATHS,
};

/**
 * The page paths a hub may own beneath its root: its landing page, and every
 * one of its pages that has moved there.
 */
function ownedPagePaths(
  hubKey: string,
  pages: readonly AdminHubPage[] = ADMIN_PAGES,
): string[] {
  return pages.filter(
    (page) => page.hub === hubKey && (page.moved || page.hubPath === page.oldPath),
  ).map((page) => page.hubPath);
}

/**
 * What a hub owns beneath its root: the page files it may hold there, and the
 * rules C2 generates there from its own pages (#4799). Those rules sit under
 * the root by design — they are each page's old-path rules relocated — so they
 * are the hub's, not collisions; any OTHER rule beneath the root still is.
 */
interface Owned {
  readonly pages: readonly string[];
  readonly rules: readonly string[];
}

const NOTHING_OWNED: Owned = { pages: [], rules: [] };

function ownedBy(hubKey: string, pages: readonly AdminHubPage[] = ADMIN_PAGES): Owned {
  return { pages: ownedPagePaths(hubKey, pages), rules: adminHubOwnedPaths(hubKey) };
}

/**
 * Why a hub prefix cannot be used: the reasons it would collide with today's
 * security map, module gates or page tree. Empty means it is safe.
 *
 * A collision means a hub path would inherit a rule that is not its page's:
 * the route map takes the FIRST matching prefix, so a page under
 * `/admin/bookings/...` would resolve to `bookings` whatever it is; under
 * `/admin/lodge/...` it would need the kiosk module; under `/admin/fees/...` it
 * would take the fee console's OR rule. An existing page under the prefix would
 * also be redirected away from its own URL when the switch goes on.
 *
 * Probing the root finds rules AT or ABOVE it; only the lists find rules
 * BELOW it, so both are needed. The rules C2 generates beneath the root from
 * the hub's own pages are excluded as `owned.rules`, as moved pages are for the
 * page tree.
 */
function hubPrefixCollisions(
  prefix: string,
  owned: Owned = NOTHING_OWNED,
  sources: PrefixCensusSources = TODAYS_SOURCES,
): string[] {
  const root = hubRoot(prefix);
  const reasons: string[] = [];

  for (const probe of [root, `${root}/x123`]) {
    const requirement = getAdminRouteRequirement(probe, "GET");
    if (requirement?.area !== "overview") {
      reasons.push(`${probe} resolves to the ${requirement?.area} area, not the catch-all`);
    }
    if (isAnyAdminAdmissionPath(probe)) reasons.push(`${probe} is an any-admin path`);
    if (isConsolidatedFeesPath(probe)) reasons.push(`${probe} takes the fee console's rule`);
    if (isRoomsBedsPath(probe)) reasons.push(`${probe} takes the Rooms & Beds rule`);
    const flags = getRequiredFeaturesForPath(probe);
    if (flags.length > 0) reasons.push(`${probe} needs the module(s) ${flags.join(", ")}`);
  }

  const foreign = (path: string) => pathCovers(root, path) && !owned.rules.includes(path);
  for (const mapPrefix of sources.routeMapPrefixes) {
    if (foreign(mapPrefix)) reasons.push(`the route-map prefix ${mapPrefix} sits under it`);
  }
  for (const { path: gated, label } of sources.gatedPaths) {
    if (foreign(gated)) reasons.push(`${gated} (${label}) sits under it`);
  }
  for (const special of sources.specialPaths) {
    if (foreign(special)) reasons.push(`the special path ${special} sits under it`);
  }
  for (const page of sources.pagePaths) {
    if (pathCovers(root, page) && !owned.pages.includes(page)) {
      reasons.push(`the existing page ${page} sits under it`);
    }
  }
  return reasons;
}

describe("the hub prefix census", () => {
  it("passes every hub's prefix", () => {
    const collisions = ADMIN_HUBS.flatMap((hub) =>
      hubPrefixCollisions(hub.prefix, ownedBy(hub.key)).map(
        (reason) => `${hub.key} (/admin/${hub.prefix}): ${reason}`,
      ),
    );
    expect(collisions).toEqual([]);
  });

  it("reads a non-empty route map", () => {
    expect(TODAYS_SOURCES.routeMapPrefixes).toContain("/admin/bookings");
    expect(Object.isFrozen(ADMIN_ROUTE_MAP)).toBe(true);
  });

  it("finds the rules C2 generates beneath each hub, and owns only those", () => {
    // Non-vacuous: every hub's generated rules really do sit under its root and
    // would otherwise be reported, so `owned.rules` is doing the excluding.
    for (const hub of ADMIN_HUBS) {
      const rules = adminHubOwnedPaths(hub.key);
      expect(rules.length, hub.key).toBeGreaterThan(0);
      expect(rules.filter((rule) => !pathCovers(hubRoot(hub.prefix), rule)), hub.key).toEqual([]);
    }
    expect(hubPrefixCollisions("finance").join("\n")).toMatch(
      /the route-map prefix \/admin\/finance\/payments sits under it/,
    );
    expect(hubPrefixCollisions("finance", ownedBy("finance"))).toEqual([]);
  });

  it.each([
    ["lodge", /kiosk/],
    ["fees", /fee console/],
    ["bookings", /bookings area/],
    ["members", /membership area/],
    ["setup", /support area/],
    ["xero", /xeroIntegration/],
  ])("rejects /admin/%s", (prefix, reason) => {
    const reasons = hubPrefixCollisions(prefix);
    expect(reasons.join("\n")).toMatch(reason);
  });

  it("lets Home own its dashboard, which is both a page and a rule at its root", () => {
    // `/admin/dashboard` resolves to `overview` whether through its own rule or
    // the catch-all, so no probe catches it; Home may use the prefix only
    // because the dashboard is its landing page and the rule is generated from it.
    expect(hubPrefixCollisions("dashboard")).toEqual([
      "the route-map prefix /admin/dashboard sits under it",
      "the existing page /admin/dashboard sits under it",
    ]);
    expect(hubPrefixCollisions("dashboard", ownedBy("dashboard"))).toEqual([]);
  });

  it("lets a hub own the pages that have moved under it, and no others", () => {
    // C5 (#4802) moved every Finance page, so their files sit under the hub.
    const financeHubPaths = [
      "/admin/finance",
      "/admin/finance/payments",
      "/admin/finance/internet-banking",
      "/admin/finance/refund-requests",
      "/admin/finance/subscriptions",
      "/admin/finance/reports",
      "/admin/finance/gst",
      "/admin/finance/xero",
      "/admin/finance/xero/member-grouping",
      "/admin/finance/xero/unallocated-payments",
      "/admin/finance/xero/records/[localModel]/[localId]",
      "/admin/finance/xero/setup",
    ];
    expect(ownedPagePaths("finance")).toEqual(financeHubPaths);
    expect(hubPrefixCollisions("finance", ownedBy("finance"))).toEqual([]);
    // Unmoved in the registry, so the file under the hub is not the hub's.
    const pages = ADMIN_PAGES.map((page) =>
      page.id === "payments" ? { ...page, moved: false } : page,
    );
    expect(ownedPagePaths("finance", pages)).toEqual(
      financeHubPaths.filter((path) => path !== "/admin/finance/payments"),
    );
    expect(hubPrefixCollisions("finance", ownedBy("finance", pages))).toEqual([
      "the existing page /admin/finance/payments sits under it",
    ]);
  });

  it("lets the Rules hub own its moved pages and the fee console's rule beneath it (C6 #4803)", () => {
    // C6 moved every Fees & booking rules page under `/admin/rules`. The fee
    // console's bookings-OR-finance rule followed it there, generated from its
    // entry, so it is the hub's own rule and no collision.
    expect(ownedPagePaths("rules")).toEqual([
      "/admin/rules",
      "/admin/rules/fees",
      "/admin/rules/seasons",
      "/admin/rules/age-tier-settings",
      "/admin/rules/promo-codes",
      "/admin/rules/booking-policies",
      "/admin/rules/booking-policies/adult-member-hosting",
      "/admin/rules/booking-policies/cancellation",
      "/admin/rules/booking-policies/group-discount",
      "/admin/rules/booking-policies/minimum-stay",
      "/admin/rules/booking-policies/periods",
      "/admin/rules/booking-policies/public-requests",
      "/admin/rules/bookings-setup",
    ]);
    expect(TODAYS_SOURCES.specialPaths).toContain("/admin/rules/fees");
    expect(hubPrefixCollisions("rules", ownedBy("rules"))).toEqual([]);
    // Owning nothing, the fee console's rule and its page are both reported.
    const unowned = hubPrefixCollisions("rules").join("\n");
    expect(unowned).toMatch(/the special path \/admin\/rules\/fees sits under it/);
    expect(unowned).toMatch(/the existing page \/admin\/rules\/fees sits under it/);
  });

  it("lets the Help & system hub own its moved pages and the rules generated beneath it (C7 #4804)", () => {
    // C7 moved every Help & system page under `/admin/system`. AI Diagnostics'
    // any-admin admission and the AI pages' module gates followed them there,
    // generated from their entries, so they are the hub's own rules.
    expect(ownedPagePaths("system")).toEqual([
      "/admin/system",
      "/admin/system/health",
      "/admin/system/issue-reports",
      "/admin/system/stuck-states",
      "/admin/system/background-jobs",
      "/admin/system/email-deliverability",
      "/admin/system/audit-log",
      "/admin/system/ai-diagnostics",
      "/admin/system/ai-assistant",
      "/admin/system/ai-connections",
      "/admin/system/backups",
      "/admin/system/backups/setup",
      "/admin/system/testing/route-error",
    ]);
    expect(TODAYS_SOURCES.specialPaths).toContain("/admin/system/ai-diagnostics");
    expect(hubPrefixCollisions("system", ownedBy("system"))).toEqual([]);
    // Owning nothing, the moved pages and the rules generated for them are reported.
    const unowned = hubPrefixCollisions("system").join("\n");
    expect(unowned).toMatch(/the special path \/admin\/system\/ai-diagnostics sits under it/);
    expect(unowned).toMatch(/\/admin\/system\/ai-assistant \([^)]*\) sits under it/);
    expect(unowned).toMatch(/the existing page \/admin\/system\/health sits under it/);
  });

  it("lets the Messages & email hub own its moved pages and the rules generated beneath it (C8 #4805)", () => {
    // C8 moved every Messages & email page under `/admin/messages`. The hub
    // mixes the membership and support areas, so no rule is generated AT its
    // root: each page's area, and the Communications, Member Notices and
    // Message Board module gates, followed it there as a rule of its own.
    expect(ownedPagePaths("messages")).toEqual([
      "/admin/messages",
      "/admin/messages/notifications",
      "/admin/messages/communications",
      "/admin/messages/notices",
      "/admin/messages/notices/[id]",
      "/admin/messages/notices/new",
      "/admin/messages/message-board",
      "/admin/messages/email-messages",
      "/admin/messages/booking-messages",
      "/admin/messages/notification-rules",
      "/admin/messages/notification-recipients",
    ]);
    expect(adminHubOwnedPaths("messages")).toContain("/admin/messages");
    expect(TODAYS_SOURCES.routeMapPrefixes).toContain("/admin/messages");
    expect(getAdminRouteRequirement("/admin/messages", "GET")?.area).toBe("overview");
    expect(hubPrefixCollisions("messages", ownedBy("messages"))).toEqual([]);
    // Owning nothing, the moved pages and the rules generated for them are reported.
    const unowned = hubPrefixCollisions("messages").join("\n");
    expect(unowned).toMatch(/the route-map prefix \/admin\/messages\/notices sits under it/);
    expect(unowned).toMatch(/\/admin\/messages\/communications \([^)]*\) sits under it/);
    expect(unowned).toMatch(/the existing page \/admin\/messages\/notifications sits under it/);
  });

  it("lets the Members hub own its moved pages and the rules generated beneath it (C9 #4806)", () => {
    // C9 moved every Members page under `/admin/membership`. The prefix is not
    // `members`: `/admin/members` is already the Members page. The hub is one
    // permission area, so no rule is generated AT its root. The induction
    // module gate followed the three induction pages there as a rule of its own.
    expect(ownedPagePaths("members")).toEqual([
      "/admin/membership",
      "/admin/membership/members",
      "/admin/membership/members/[id]",
      "/admin/membership/members/[id]/merge",
      "/admin/membership/member-applications",
      "/admin/membership/membership-cancellations",
      "/admin/membership/family-groups",
      "/admin/membership/induction",
      "/admin/membership/induction/[id]/print",
      "/admin/membership/induction/settings",
      "/admin/membership/deletion-requests",
      "/admin/membership/committee",
      "/admin/membership/membership-setup",
      "/admin/membership/membership-types",
      "/admin/membership/member-fields",
      "/admin/membership/subscription-lockout",
      "/admin/membership/subscription-categories",
    ]);
    expect(adminHubOwnedPaths("members")).toContain("/admin/membership");
    expect(TODAYS_SOURCES.routeMapPrefixes).toContain("/admin/membership");
    expect(getAdminRouteRequirement("/admin/membership", "GET")?.area).toBe("overview");
    // The hub's key is `members`; the prefix the census probes is `membership`.
    expect(hubPrefixCollisions("membership", ownedBy("members"))).toEqual([]);
    // Owning nothing, the moved pages and the rules generated for them are reported.
    const unowned = hubPrefixCollisions("membership").join("\n");
    expect(unowned).toMatch(/the route-map prefix \/admin\/membership\/induction sits under it/);
    expect(unowned).toMatch(/\/admin\/membership\/induction \([^)]*\) sits under it/);
    expect(unowned).toMatch(/the existing page \/admin\/membership\/members sits under it/);
  });

  it("lets the Bookings hub own its moved pages and the rules generated beneath it (C10 #4807)", () => {
    // C10 moved every Bookings page under `/admin/booking-desk`. The prefix is
    // not `bookings`: `/admin/bookings` is already the Bookings page. The root
    // stays the overview catch-all. The bed-allocation and waitlist module
    // gates followed their pages and are owned with them.
    expect(ownedPagePaths("bookings")).toEqual([
      "/admin/booking-desk",
      "/admin/booking-desk/bookings",
      "/admin/booking-desk/booking-requests",
      "/admin/booking-desk/book",
      "/admin/booking-desk/booking-import",
      "/admin/booking-desk/booking-import/[id]",
      "/admin/booking-desk/bed-allocation",
      "/admin/booking-desk/waitlist",
    ]);
    expect(getAdminRouteRequirement("/admin/booking-desk", "GET")?.area).toBe("overview");
    expect(adminHubOwnedPaths("bookings")).toContain("/admin/booking-desk");
    expect(TODAYS_SOURCES.routeMapPrefixes).toContain("/admin/booking-desk");
    expect(hubPrefixCollisions("booking-desk", ownedBy("bookings"))).toEqual([]);
    const unowned = hubPrefixCollisions("booking-desk").join("\n");
    expect(unowned).toMatch(/\/admin\/booking-desk\/bed-allocation \(bedAllocation prefix\) sits under it/);
    expect(unowned).toMatch(/\/admin\/booking-desk\/waitlist \(waitlist prefix\) sits under it/);
    expect(unowned).toMatch(/the existing page \/admin\/booking-desk\/bookings sits under it/);
    expect(unowned).toMatch(/the route-map prefix \/admin\/booking-desk\/bookings sits under it/);
  });

  it("lets the Lodge hub own every one of its pages and the rules generated beneath it (C11 #4808)", () => {
    // C11 moved every Lodge page under `/admin/lodge-ops`. The prefix is not
    // `lodge`: `/admin/lodge` is the kiosk page and a kiosk module prefix, and
    // the kiosk moved to `/admin/lodge-ops/lodge`. The root stays the overview
    // catch-all. Each page's module gate followed it and is owned with it.
    const owned = ownedPagePaths("lodge-ops");
    expect(owned).toEqual([
      "/admin/lodge-ops",
      "/admin/lodge-ops/lodges",
      "/admin/lodge-ops/lodges/[id]",
      "/admin/lodge-ops/lodges/[id]/central-lodge",
      "/admin/lodge-ops/lodges/[id]/display",
      "/admin/lodge-ops/lodges/[id]/roster",
      "/admin/lodge-ops/lodges/[id]/setup",
      "/admin/lodge-ops/rooms-beds",
      "/admin/lodge-ops/lodge",
      "/admin/lodge-ops/hut-leaders",
      "/admin/lodge-ops/roster",
      "/admin/lodge-ops/roster/[date]/print",
      "/admin/lodge-ops/chores",
      "/admin/lodge-ops/work-parties",
      "/admin/lodge-ops/lodge-instructions",
      "/admin/lodge-ops/maintenance-reports",
      "/admin/lodge-ops/food-orders",
      "/admin/lodge-ops/display",
      "/admin/lodge-ops/display/builder",
      "/admin/lodge-ops/display/devices",
      "/admin/lodge-ops/display/layouts",
      "/admin/lodge-ops/display/preview",
      "/admin/lodge-ops/display/reference",
      "/admin/lodge-ops/display/setup",
      "/admin/lodge-ops/display/templates",
      "/admin/lodge-ops/lockers",
      "/admin/lodge-ops/calendar",
    ]);
    expect(owned).toContain("/admin/lodge-ops");
    expect(
      ADMIN_PAGES.filter((entry) => entry.hub === "lodge-ops" && !entry.moved).map((entry) => entry.id),
    ).toEqual(["lodge-ops-landing"]);
    expect(getAdminRouteRequirement("/admin/lodge-ops", "GET")?.area).toBe("overview");
    expect(hubPrefixCollisions("lodge-ops", ownedBy("lodge-ops"))).toEqual([]);
    expect(adminHubOwnedPaths("lodge-ops")).toContain("/admin/lodge-ops");
    expect(TODAYS_SOURCES.routeMapPrefixes).toContain("/admin/lodge-ops");
    const unowned = hubPrefixCollisions("lodge-ops").join("\n");
    expect(unowned).toMatch(/the existing page \/admin\/lodge-ops\/display sits under it/);
    expect(unowned).toMatch(/the existing page \/admin\/lodge-ops\/lodge sits under it/);
    expect(unowned).toMatch(/\/admin\/lodge-ops\/lodge \(kiosk prefix\) sits under it/);
    expect(unowned).toMatch(/\/admin\/lodge-ops\/lockers \(lockers prefix\) sits under it/);
    expect(unowned).toMatch(/the route-map prefix \/admin\/lodge-ops\/rooms-beds sits under it/);
  });

  it("lets the Club settings hub own all sixteen of its pages, and not its root (C12 #4809)", () => {
    // Part 1 moved `setup` (with `finance` and `foundations`) and the four
    // `*/setup` wizards under `/admin/settings`; part 2 moved the other nine.
    const settings = ADMIN_PAGES.filter((entry) => entry.hub === "settings");
    expect(settings.filter((entry) => entry.moved).map((entry) => entry.id)).toEqual([
      "setup",
      "setup-finance",
      "setup-foundations",
      "modules",
      "security",
      "access-roles",
      "privacy-retention",
      "club-time",
      "club-format",
      "environment",
      "config-transfer",
      "integrations",
      "stripe-setup",
      "google-setup",
      "alpine-server-setup",
      "video-meetings-setup",
    ]);
    expect(settings.filter((entry) => !entry.moved).map((entry) => entry.id)).toEqual([
      "settings-landing",
    ]);
    const owned = ownedPagePaths("settings");
    expect(owned).toEqual([
      "/admin/settings",
      "/admin/settings/setup",
      "/admin/settings/setup/finance",
      "/admin/settings/setup/foundations",
      "/admin/settings/modules",
      "/admin/settings/security",
      "/admin/settings/access-roles",
      "/admin/settings/privacy-retention",
      "/admin/settings/club-time",
      "/admin/settings/club-format",
      "/admin/settings/environment",
      "/admin/settings/config-transfer",
      "/admin/settings/integrations",
      "/admin/settings/stripe/setup",
      "/admin/settings/google/setup",
      "/admin/settings/alpine-server/setup",
      "/admin/settings/video-meetings/setup",
    ]);
    // The hub root is the landing: overview on the map, and owned with the hub.
    expect(owned).toContain("/admin/settings");
    expect(TODAYS_SOURCES.routeMapPrefixes).toContain("/admin/settings");
    expect(getAdminRouteRequirement("/admin/settings", "GET")?.area).toBe("overview");
    expect(hubPrefixCollisions("settings", ownedBy("settings"))).toEqual([]);
    // Unmoved in the registry, so the file under the hub is not the hub's.
    const pages = ADMIN_PAGES.map((page) =>
      page.id === "google-setup" ? { ...page, moved: false } : page,
    );
    expect(hubPrefixCollisions("settings", ownedBy("settings", pages))).toEqual([
      "the existing page /admin/settings/google/setup sits under it",
    ]);
  });

  /**
   * A rule that sits only BELOW the root, where a probe of the root cannot see
   * it. Today's tree has no such case, so each source is given one.
   */
  it.each([
    [
      "route map",
      { routeMapPrefixes: [...TODAYS_SOURCES.routeMapPrefixes, "/admin/zz-hub/child"] },
      "the route-map prefix /admin/zz-hub/child sits under it",
    ],
    [
      "module gates",
      {
        gatedPaths: [...TODAYS_SOURCES.gatedPaths, { path: "/admin/zz-hub/child", label: "kiosk prefix" }],
      },
      "/admin/zz-hub/child (kiosk prefix) sits under it",
    ],
    [
      "special rules",
      { specialPaths: [...TODAYS_SOURCES.specialPaths, "/admin/zz-hub/child"] },
      "the special path /admin/zz-hub/child sits under it",
    ],
    [
      "page tree",
      { pagePaths: [...ON_DISK_PAGE_PATHS, "/admin/zz-hub/child"] },
      "the existing page /admin/zz-hub/child sits under it",
    ],
  ])("rejects a prefix whose only collision is nested in the %s", (_source, override, reason) => {
    expect(hubPrefixCollisions("zz-hub")).toEqual([]);
    expect(hubPrefixCollisions("zz-hub", NOTHING_OWNED, { ...TODAYS_SOURCES, ...override })).toEqual([reason]);
  });
});

describe("the entries' shape", () => {
  it("puts every hub path under its own hub's prefix, keeping the old relative path", () => {
    const drift = ADMIN_HUBS.flatMap((hub) =>
      ADMIN_PAGES.filter((page) => page.hub === hub.key).flatMap((page) => {
        const root = hubRoot(hub.prefix);
        const expected =
          page.hubPath === root
            ? root
            : `${root}${page.oldPath.slice("/admin".length)}`;
        return pathCovers(root, page.hubPath) && page.hubPath === expected
          ? []
          : [`${page.id}: ${page.hubPath}`];
      }),
    );
    expect(drift).toEqual([]);
  });

  it("lets Home's dashboard and each other hub's landing be that hub's root", () => {
    const roots = ADMIN_PAGES.filter((page) =>
      ADMIN_HUBS.some((hub) => page.hubPath === hubRoot(hub.prefix)),
    ).map((page) => page.id);
    expect(roots.sort()).toEqual(
      [
        "bookings-landing",
        "dashboard",
        "finance-landing",
        "lodge-ops-landing",
        "members-landing",
        "messages-landing",
        "rules-landing",
        "settings-landing",
        "system-landing",
        "website-landing",
      ].sort(),
    );
  });

  it("has moved the Website, Finance, Fees & booking rules, Help & system, Messages & email, Bookings, Members, Lodge and Club settings hubs, and nothing else (C4 #4801, C5 #4802, C6 #4803, C7 #4804, C8 #4805, C9 #4806, C10 #4807, C11 #4808, C12 #4809)", () => {
    expect(
      ADMIN_PAGES.filter((page) => page.moved)
        .map((page) => page.id)
        .sort(),
    ).toEqual([
      "access-roles",
      "age-tier-settings",
      "ai-assistant",
      "ai-connections",
      "ai-diagnostics",
      "alpine-server-setup",
      "appearance",
      "audit-log",
      "background-jobs",
      "backups",
      "backups-setup",
      "bed-allocation",
      "book",
      "booking-import",
      "booking-import-batch",
      "booking-messages",
      "booking-policies",
      "booking-policies-adult-member-hosting",
      "booking-policies-cancellation",
      "booking-policies-group-discount",
      "booking-policies-minimum-stay",
      "booking-policies-periods",
      "booking-policies-public-requests",
      "booking-requests",
      "bookings",
      "bookings-setup",
      "calendar",
      "chores",
      "club-format",
      "club-identity",
      "club-time",
      "committee",
      "communications",
      "config-transfer",
      "deletion-requests",
      "display",
      "display-builder",
      "display-devices",
      "display-layouts",
      "display-preview",
      "display-reference",
      "display-setup",
      "display-templates",
      "email-deliverability",
      "email-messages",
      "environment",
      "family-groups",
      "fees",
      "food-orders",
      "google-setup",
      "gst",
      "health",
      "hut-leaders",
      "image-manager",
      "induction",
      "induction-print",
      "induction-settings",
      "integrations",
      "internet-banking",
      "issue-reports",
      "lockers",
      "lodge-central-lodge",
      "lodge-detail",
      "lodge-display",
      "lodge-instructions",
      "lodge-kiosk",
      "lodge-roster",
      "lodge-setup",
      "lodges",
      "maintenance-reports",
      "member-applications",
      "member-detail",
      "member-fields",
      "member-merge",
      "members",
      "membership-cancellations",
      "membership-setup",
      "membership-types",
      "message-board",
      "modules",
      "mountain-conditions",
      "notice-detail",
      "notice-new",
      "notices",
      "notification-recipients",
      "notification-rules",
      "notifications",
      "page-content",
      "payments",
      "privacy-retention",
      "promo-codes",
      "refund-requests",
      "reports",
      "rooms-beds",
      "roster",
      "roster-print",
      "seasons",
      "security",
      "setup",
      "setup-finance",
      "setup-foundations",
      "site-banners",
      "site-content",
      "site-style",
      "stripe-setup",
      "stuck-states",
      "subscription-categories",
      "subscription-lockout",
      "subscriptions",
      "testing-route-error",
      "video-meetings-setup",
      "waitlist",
      "work-parties",
      "xero",
      "xero-member-grouping",
      "xero-record",
      "xero-setup",
      "xero-unallocated-payments",
    ]);
    expect(new Set(ADMIN_PAGES.filter((page) => page.moved).map((page) => page.hub))).toEqual(
      new Set(["website", "finance", "rules", "messages", "system", "bookings", "members", "lodge-ops", "settings"]),
    );
    // Each of those hubs moved whole: no page of theirs was left behind. Club
    // settings moved in two parts (C12 #4809), the setup pages and the four
    // wizards first and its other nine pages second. What remains unmoved is
    // Home's dashboard and each other hub's landing (C13 #4810).
    expect(
      new Set(ADMIN_PAGES.filter((page) => !page.moved).map((page) => page.hub)),
    ).toEqual(
      new Set([
        "dashboard",
        "bookings",
        "rules",
        "finance",
        "members",
        "lodge-ops",
        "website",
        "messages",
        "system",
        "settings",
      ]),
    );
  });

  /**
   * A directory move carries everything beneath it, whichever hub those pages
   * belong to: `/admin/setup` holds pages of Settings, Rules, Members and
   * System. So no page may be moved while a page under its old path is not.
   */
  function movedOverUnmoved(pages: readonly AdminHubPage[]): string[] {
    return pages
      .filter((page) => page.moved)
      .flatMap((page) =>
        pages
          .filter(
            (other) =>
              !other.moved &&
              other.oldPath !== page.oldPath &&
              pathCovers(page.oldPath, other.oldPath),
          )
          .map((other) => `${page.id} is moved but ${other.id} beneath it is not`),
      );
  }

  it("moves no page while a page beneath it, in any hub, stays", () => {
    expect(movedOverUnmoved(ADMIN_PAGES)).toEqual([]);
  });

  it("lets setup move with its own hub, now that it holds no other hub's page", () => {
    // Until S1 (#4796) retired setup/booking-rules, setup/cancellation and
    // setup/integrations, those three (Rules, Members, System) held setup back.
    expect(
      ADMIN_PAGES.filter((page) => page.oldPath.startsWith("/admin/setup/") && page.hub !== "settings")
        .map((page) => page.id),
    ).toEqual([]);
    const settingsOnly = ADMIN_PAGES.map((page) => ({
      ...page,
      moved: page.hub === "settings",
    }));
    expect(movedOverUnmoved(settingsOnly)).toEqual([]);
    // The guard still bites: setup moved, setup/finance left behind.
    const halfMoved = settingsOnly.map((page) =>
      page.id === "setup-finance" ? { ...page, moved: false } : page,
    );
    expect(movedOverUnmoved(halfMoved)).toEqual([
      "setup is moved but setup-finance beneath it is not",
    ]);
  });

  it("moves the pages of one hub that share a directory together", () => {
    // A move is a `git mv` of the top-level directory, so its pages cannot be
    // half moved — and a static sibling must never be left behind for a moved
    // dynamic one (`/notices/new` beside `/notices/[id]`) to claim.
    const drift = ADMIN_PAGES.flatMap((page) =>
      ADMIN_PAGES.filter(
        (other) =>
          other.hub === page.hub &&
          other.oldPath.split("/")[2] === page.oldPath.split("/")[2] &&
          other.moved !== page.moved,
      ).map((other) => `${page.id} and ${other.id}`),
    );
    expect(drift).toEqual([]);
  });

  it("uses only plain [name] dynamic segments", () => {
    const odd = ADMIN_PAGES.filter((page) =>
      page.oldPath
        .split("/")
        .some((segment) => segment.startsWith("[") && !/^\[[A-Za-z][A-Za-z0-9]*\]$/.test(segment)),
    ).map((page) => page.oldPath);
    expect(odd).toEqual([]);
  });
});

/**
 * A redirect-only page: a `page.tsx` that calls `redirect()` and never returns
 * anything to render, read from the file itself so the census cannot drift.
 * An ordinary page that redirects only on some condition (no session, the
 * layout guard's answer) returns its content, so it is not one.
 */
function isRedirectOnlySource(source: string): boolean {
  const code = stripComments(source);
  return /\b(?:permanentRedirect|redirect)\(/.test(code) && !/\breturn\b/.test(code);
}

describe("which pages are menu and palette destinations", () => {

  /**
   * Static pages that name their record in the QUERY and cannot open without
   * it, so they are details although no `[param]` says so (S2 #4797). Each is
   * reviewed: the page must show only an error when opened bare, because the
   * command palette would otherwise offer a link that errors.
   */
  const QUERY_DETAIL_PAGES: Readonly<Record<string, string>> = {
    "display-preview": "needs ?templateId= and ?previewLodge=; says so and stops without them",
  };

  it("finds each query-named detail page reading its query", () => {
    for (const id of Object.keys(QUERY_DETAIL_PAGES)) {
      const page = ADMIN_PAGES.find((candidate) => candidate.id === id);
      expect(page, id).toBeDefined();
      const file = PAGE_FILE_BY_PATH.get(diskPath(page!));
      const source = stripComments(fs.readFileSync(path.join(process.cwd(), file!), "utf8"));
      expect(source, id).toMatch(/location\.search|useSearchParams|searchParams/);
    }
  });

  it("classifies every page from its path and its file", () => {
    const drift = ADMIN_PAGES.flatMap((page) => {
      const hub = ADMIN_HUBS.find((candidate) => candidate.key === page.hub);
      const landingRoot =
        hub !== undefined && hub.key !== "dashboard" && page.oldPath === hubRoot(hub.prefix);
      const expected = landingRoot
        ? "landing"
        : page.oldPath.startsWith("/admin/testing/")
          ? "test"
          : page.oldPath.endsWith("/print")
            ? "print"
            : /\[[^\]/]+\]/.test(page.oldPath) || page.id in QUERY_DETAIL_PAGES
              ? "detail"
              : "page";
      return expected === page.kind ? [] : [`${page.id}: registry ${page.kind}, expected ${expected}`];
    });
    expect(drift).toEqual([]);
  });

  it("offers no page with a [param] in its path", () => {
    expect(
      ADMIN_PAGES.filter(
        (page) => isAdminMenuDestination(page) && page.oldPath.includes("["),
      ).map((page) => page.id),
    ).toEqual([]);
  });

  it("finds the test probe, and counts the pages that are not destinations", () => {
    expect(
      ADMIN_PAGES.filter((page) => page.kind === "test").map((page) => page.id),
    ).toEqual(["testing-route-error"]);
    // 27 until C18 (#4815) retired the four redirect-only pages.
    expect(ADMIN_PAGES.filter((page) => !isAdminMenuDestination(page))).toHaveLength(23);
  });

  /**
   * No admin page on disk only redirects (C18 #4815): an old URL that only
   * forwards is a retired page, redirected once by `next.config.ts` ahead of
   * the proxy, never a page that answers with a second hop. Every `page.tsx`
   * under `src/app/(admin)` is read, registered or not.
   */
  it("has no redirect-only page on disk", () => {
    expect(adminPageFiles.length).toBeGreaterThan(100);
    const redirectOnly = adminPageFiles
      .filter((file) => isRedirectOnlySource(fs.readFileSync(file, "utf8")))
      .map(toRepoRelative);
    expect(redirectOnly).toEqual([]);
  });

  it("tells a redirect-only page from one that redirects only on a condition", () => {
    // The shapes the four retired pages had, and the ordinary pages beside them.
    expect(isRedirectOnlySource(`export default function P() {\n  redirect(adminHref("fees"));\n}`)).toBe(true);
    expect(
      isRedirectOnlySource(`export default async function P({ searchParams }) {\n  const params = await searchParams;\n  permanentRedirect(build(params));\n}`),
    ).toBe(true);
    expect(
      isRedirectOnlySource(`export default async function P() {\n  if (!session) redirect("/login");\n  return <Client />;\n}`),
    ).toBe(false);
    // A `return` in a comment is not a render.
    expect(isRedirectOnlySource(`// return to the fee console\nexport default function P() { redirect("/x"); }`)).toBe(true);
  });
});

describe("adminHref", () => {
  it("is on since C18 (#4815)", () => {
    // Rollback is setting it back to false: the off-state behaviour stays
    // tested below through resolveAdminHref(page, false) and loadNextConfig({ live: false }).
    expect(ADMIN_HUBS_LIVE).toBe(true);
  });

  it("links every page at its hub path today, and at its old path were the switch off", () => {
    expect(adminHref("payments")).toBe(getAdminPage("payments").hubPath);
    expect(adminHref("dashboard")).toBe("/admin/dashboard");
    expect(adminHref("member-merge", { id: "m 1/2" })).toBe(
      getAdminPage("member-merge").hubPath.replace("[id]", "m%201%2F2"),
    );
    expect(adminHref("payments")).not.toBe(getAdminPage("payments").oldPath);
    const params = { id: "x", date: "x", localModel: "x", localId: "x" };
    for (const page of ADMIN_PAGES) {
      expect(resolveAdminHref(page, ADMIN_HUBS_LIVE, params)).toBe(concrete(page.hubPath).replaceAll("x123", "x"));
      expect(resolveAdminHref(page, false, params)).toBe(concrete(page.oldPath).replaceAll("x123", "x"));
    }
  });

  it("links the hub path only when the switch is on AND the page has moved", () => {
    // A page that has not moved is not sent to its hub path by the switch
    // alone. Every hub but the dashboard has moved whole since C12 part 2
    // (#4809), so the unmoved specimen is a synthetic copy of Modules (a
    // Settings page). The member page has moved (C9), so it does go once the
    // switch is on.
    const moved = ADMIN_PAGES.find((candidate) => candidate.id === "modules")!;
    const page = { ...moved, moved: false };
    expect(moved.moved).toBe(true);
    expect(resolveAdminHref(page, true)).toBe(page.oldPath);
    expect(resolveAdminHref(moved, false)).toBe(page.oldPath);
    expect(resolveAdminHref(moved, true)).toBe(page.hubPath);
    const member = ADMIN_PAGES.find((candidate) => candidate.id === "member-detail")!;
    expect(resolveAdminHref(member, true, { id: "a" })).toBe("/admin/membership/members/a");
    expect(resolveAdminHref(member, false, { id: "a" })).toBe("/admin/members/a");
  });

  it("refuses an unknown id and a missing parameter", () => {
    // @ts-expect-error -- not a registered page id
    expect(() => adminHref("no-such-page")).toThrow(/unknown admin page/);
    // @ts-expect-error -- a dynamic page needs its parameters
    expect(() => adminHref("member-detail")).toThrow(/missing the "id" parameter/);
  });
});

// ---------------------------------------------------------------------------
// Merged pages (S1 #4796): tabs, anchors and the retired pages.
// ---------------------------------------------------------------------------

/**
 * A registry path spelled another way at each static segment below `/admin`:
 * `case` capitalises it, `escape` percent-encodes its first character. Dynamic
 * segments are filled with `x123` either way.
 */
function respell(registryPath: string, how: "case" | "escape"): string {
  return registryPath
    .split("/")
    .map((segment, index) => {
      if (index < 2 || segment.startsWith("[")) return segment.startsWith("[") ? "x123" : segment;
      return how === "case"
        ? segment.charAt(0).toUpperCase() + segment.slice(1)
        : `%${segment.charCodeAt(0).toString(16).toUpperCase()}${segment.slice(1)}`;
    })
    .join("/");
}

describe("isInexactAdminPagePath", () => {
  it("passes every page's old and hub path as written, with a query, a trailing slash or a path beneath", () => {
    const refused = ADMIN_PAGES.flatMap((page) =>
      [page.oldPath, page.hubPath].flatMap((registryPath) => {
        const url = concrete(registryPath);
        return [url, `${url}/`, `${url}?tab=x&Q=Y`, `${url}/beneath/More`].filter((candidate) =>
          isInexactAdminPagePath(candidate),
        );
      }),
    );
    expect(refused).toEqual([]);
  });

  it.each(["case", "escape"] as const)(
    "refuses every page's old and hub path respelled by %s, and beneath it",
    (how) => {
      const passed = ADMIN_PAGES.flatMap((page) =>
        [page.oldPath, page.hubPath]
          .filter((registryPath) => registryPath.split("/").length > 2)
          .flatMap((registryPath) => {
            const url = respell(registryPath, how);
            return [url, `${url}/`, `${url}?q=1`, `${url}/beneath`].filter(
              (candidate) => !isInexactAdminPagePath(candidate),
            );
          }),
      );
      expect(passed).toEqual([]);
      expect(respell("/admin/site-style", how)).not.toBe("/admin/site-style");
    },
  );

  it("refuses the whole prefix respelled, and one child below an exact parent", () => {
    for (const url of [
      "/ADMIN/site-style",
      "/Admin/website/site-style",
      "/admin/appearance/Identity",
      "/admin/website/appearance/IDENTITY",
      "/admin/notices/NEW",
    ]) {
      expect(isInexactAdminPagePath(url), url).toBe(true);
    }
  });

  it("lets a dynamic segment carry any value, and leaves paths no page has alone", () => {
    for (const url of [
      "/admin/members/AbC%20D",
      "/admin/members/AbC/merge",
      "/admin/xero/records/Booking/b-1",
      "/admin/lodges/Main-Lodge/setup",
      "/admin/Nope",
      "/admin/payments/Unknown",
      "/finance/Payments",
      "/Dashboard",
      "/",
      "",
    ]) {
      expect(isInexactAdminPagePath(url), url).toBe(false);
    }
  });

  it("still compares a registry whose static segment is not lower case", () => {
    // The lower-case shortcut must not apply to it.
    const weird = { ...ADMIN_PAGES[0]!, oldPath: "/admin/Weird", hubPath: "/admin/zz/Weird" };
    expect(isInexactAdminPagePath("/admin/weird", [weird])).toBe(true);
    expect(isInexactAdminPagePath("/admin/zz/weird", [weird])).toBe(true);
    expect(isInexactAdminPagePath("/admin/Weird", [weird])).toBe(false);
  });

  it("leaves a malformed escape as it is rather than throwing", () => {
    expect(isInexactAdminPagePath("/admin/site-%E0%A4%A")).toBe(false);
    expect(isInexactAdminPagePath("/admin/%E0%A4%A/x")).toBe(false);
  });
});

/** #4959: the Stuck States signals whose card links to their own named rows. */
const STUCK_STATE_ROW_ANCHORS = [
  "payment-group-settlement-refund-unexecuted",
  "payment-cancelled-refund-unrecorded",
  "payment-recovery-exhausted",
  "payment-group-settlement-stale",
  "booking-unnamed-placeholder-guests",
];
/** The money check rows (#4910), whose ids `stuck-state-money-signals.ts` writes out. */
const STUCK_STATE_MONEY_ROW_ANCHORS = [
  "payment-booking-money-census-drift",
  "payment-booking-money-census-known",
  "payment-negative-credit-balances",
  "payment-orphaned-applied-credit",
];

describe("tabs and anchors", () => {
  it("links a tab, the default one without a query, and a section", () => {
    expect(adminTabHref("family-groups", "suggestions")).toBe(`${adminHref("family-groups")}?tab=suggestions`);
    expect(adminTabHref("family-groups", "groups")).toBe(adminHref("family-groups"));
    expect(adminTabHref("membership-cancellations", "settings")).toBe(
      `${adminHref("membership-cancellations")}?tab=settings`,
    );
    expect(adminAnchorHref("health", "integration-readiness")).toBe(
      `${adminHref("health")}#integration-readiness`,
    );
  });

  it("reads a tab, falling back to the first for anything it does not declare", () => {
    expect(parseAdminPageTab("family-groups", "suggestions")).toBe("suggestions");
    expect(parseAdminPageTab("family-groups", null)).toBe("groups");
    expect(parseAdminPageTab("family-groups", "settings")).toBe("groups");
    expect(parseAdminPageTab("membership-cancellations", "settings")).toBe("settings");
    expect(parseAdminPageTab("membership-cancellations", "")).toBe("requests");
  });

  it("refuses a tab or an anchor the page does not declare", () => {
    // @ts-expect-error -- not one of family-groups' tabs
    expect(() => adminTabHref("family-groups", "settings")).toThrow(/no "settings" tab/);
    // @ts-expect-error -- payments declares no tabs
    expect(() => adminTabHref("payments", "x")).toThrow(/no "x" tab/);
    // @ts-expect-error -- not one of health's anchors
    expect(() => adminAnchorHref("health", "nowhere")).toThrow(/no "nowhere" anchor/);
  });

  it("names tabs and anchors only on the pages that hold a merged page or a linked section", () => {
    expect(
      ADMIN_PAGES.filter((page) => page.tabs.length > 0 || page.anchors.length > 0)
        .map((page) => [page.id, [...page.tabs], [...page.anchors]]),
    ).toEqual([
      ["booking-requests", ["approvals", "changes", "exceptions", "public"], []],
      ["membership-cancellations", ["requests", "settings"], []],
      ["family-groups", ["groups", "suggestions"], []],
      ["health", [], ["integration-readiness"]],
      ["stuck-states", [], ["bank-refund-voids", ...STUCK_STATE_ROW_ANCHORS, ...STUCK_STATE_MONEY_ROW_ANCHORS]],
    ]);
  });

  /**
   * Follow static value imports/re-exports within the entry file's directory,
   * including relative and @/ paths and index barrels. An unimported sibling is
   * not page source. This proves import reachability, not conditional rendering;
   * shared components outside this directory still need COMPONENT_ANCHORS below.
   * An anchor whose element id is minted by a helper, rather than written as a
   * string literal, is deliberately not supported: the census looks for the
   * literal, so such an anchor fails until its element writes the id out.
   */
  function reachableSources(entry: string): string {
    const file = path.resolve(entry);
    const dir = path.dirname(file);
    const sources = new Map<string, string>();
    function visit(file: string) {
      if (sources.has(file)) return;
      const source = stripComments(fs.readFileSync(file, "utf8"));
      sources.set(file, source);
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      for (const node of parsed.statements) {
        if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) continue;
        if (ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly) continue;
        const specifier = node.moduleSpecifier;
        if (!specifier || !ts.isStringLiteral(specifier)) continue;
        const name = specifier.text;
        const base = name.startsWith("@/")
          ? path.resolve("src", name.slice(2))
          : name.startsWith(".") ? path.resolve(path.dirname(file), name) : null;
        if (!base || !base.startsWith(dir + path.sep)) continue;
        const resolved = [base, base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]
          .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
        if (resolved) visit(resolved);
      }
    }
    visit(file);
    return [...sources.values()].join("\n");
  }

  /** The page's own file, and what it reaches by static imports in its directory. */
  function pageSources(page: AdminHubPage): string {
    return reachableSources(PAGE_FILE_BY_PATH.get(diskPath(page))!);
  }

  it("follows a page's static imports and no unimported sibling, on a fixture tree", () => {
    // A fixture, not a production page: the census logic is proved without
    // depending on which real components a page happens to import today.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "page-sources-"));
    const dir = path.join(root, "app");
    try {
      fs.mkdirSync(path.join(dir, "_components", "barrel"), { recursive: true });
      const write = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), body);
      write("page.tsx", [
        'import { Used } from "./_components/used";',
        'import { Barreled } from "./_components/barrel";',
        'import type { TypeOnly } from "./_components/type-only";',
        'import { Outside } from "../outside";',
        'export default function Page() { return <Used id="page-literal" />; }',
      ].join("\n"));
      write("_components/used.tsx", 'import { Page } from "../page";\nexport const Used = "reached-used";');
      write("_components/barrel/index.ts", 'export * from "../deep";');
      write("_components/deep.tsx", 'export const Barreled = "reached-deep";');
      write("_components/type-only.tsx", 'export type TypeOnly = "skipped-type-only";');
      write("_components/unimported.tsx", 'export const Sibling = "skipped-sibling";');
      fs.writeFileSync(path.join(root, "outside.tsx"), "export const Outside = 1;");
      const reached = reachableSources(path.join(dir, "page.tsx"));
      expect(reached).toContain("page-literal");
      expect(reached).toContain("reached-used");
      expect(reached).toContain("reached-deep");
      expect(reached).not.toContain("skipped-type-only");
      expect(reached).not.toContain("skipped-sibling");
      expect(reached).not.toContain("Outside = 1");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  /**
   * Tabbed pages that render their own tab triggers, reviewed, each from a
   * list it reads from the registry rather than writes out: Booking Requests
   * (C18 #4815) badges every tab with its own queue count and opens a bare
   * link on the first tab with work (#4969), which the shared shell does not.
   */
  const OWN_TAB_SHELLS: Readonly<Record<string, { readonly renders: string; readonly list: readonly string[] }>> = {
    "booking-requests": { renders: "BOOKING_REQUESTS_TABS.map(", list: BOOKING_REQUESTS_TABS },
  };

  it("has each tabbed page render the shared tab shell for itself, with every tab", () => {
    // `AdminPageTabs` reads `?tab=` through `parseAdminPageTab`; the tabs a page
    // hands it are typed against the registry, but only this sees a tab left out.
    const drift = ADMIN_PAGES.filter((page) => page.tabs.length > 0).flatMap((page) => {
      const source = pageSources(page).replace(/\s+/g, " ");
      const own = OWN_TAB_SHELLS[page.id];
      if (own) {
        return [
          ...(source.includes(own.renders) ? [] : [`${page.id}: no ${own.renders}`]),
          ...(own.list === page.tabs ? [] : [`${page.id}: its tab list is not the registry's`]),
        ];
      }
      return [
        ...(source.includes(`<AdminPageTabs page="${page.id}"`) ? [] : [`${page.id}: no AdminPageTabs`]),
        ...page.tabs
          .filter((tab) => !source.includes(`{ value: "${tab}",`))
          .map((tab) => `${page.id}: no "${tab}" tab`),
      ];
    });
    expect(drift).toEqual([]);
  });

  /**
   * An anchor whose element is a shared component's, outside the page's
   * directory: the page must render the component, and the component must give
   * its element the id through the registry-typed constant pinned below.
   *
   * #4959: each Stuck States signal's table row is the item's own element. The
   * page renders `<TableRow id={item.id}`, and the dashboard module (or, for the
   * money check rows of #4910, its money signals module) writes each signal's id
   * out as a literal, so the anchor is the id the card links to.
   */
  const COMPONENT_ANCHORS: Record<
    string,
    { readonly renders: string; readonly file: string; readonly id: string }
  > = {
    "bank-refund-voids": {
      renders: "<BankRefundVoidsToAnswerPanel",
      file: "src/components/admin/bank-refund-voids-to-answer-panel.tsx",
      id: "id={BANK_REFUND_VOIDS_ANCHOR}",
    },
    ...Object.fromEntries(
      STUCK_STATE_ROW_ANCHORS.map((anchor) => [
        anchor,
        { renders: "<TableRow id={item.id}", file: "src/lib/stuck-state-dashboard.ts", id: `id: "${anchor}"` },
      ]),
    ),
    ...Object.fromEntries(
      STUCK_STATE_MONEY_ROW_ANCHORS.map((anchor) => [
        anchor,
        { renders: "<TableRow id={item.id}", file: "src/lib/stuck-state-money-signals.ts", id: `id: "${anchor}"` },
      ]),
    ),
  };

  /** Why `anchor` is not rendered by `page`, or `null` when it is. */
  function anchorDrift(page: AdminHubPage, anchor: string): string | null {
    const source = pageSources(page);
    const component = COMPONENT_ANCHORS[anchor];
    if (component !== undefined) {
      if (!source.includes(component.renders)) return `${page.id}: no ${component.renders}`;
      const own = stripComments(fs.readFileSync(path.join(process.cwd(), component.file), "utf8"));
      return own.includes(component.id) ? null : `${page.id}: ${component.file} has no ${component.id}`;
    }
    return source.includes(`"${anchor}"`) ? null : `${page.id}: no "${anchor}"`;
  }

  it("has each anchored page render every anchor as an element id", () => {
    const drift = ADMIN_PAGES.flatMap((page) =>
      page.anchors.flatMap((anchor) => anchorDrift(page, anchor) ?? []),
    );
    expect(drift).toEqual([]);
  });

  it("declares the voided bank refund notes anchor as the id its panel is given (C7 #4804)", () => {
    // The panel writes `id={BANK_REFUND_VOIDS_ANCHOR}`; its stuck-state row links
    // with adminAnchorHref. One spelling, typed against the registry.
    expect(BANK_REFUND_VOIDS_ANCHOR).toBe("bank-refund-voids");
    expect(getAdminPage("stuck-states").anchors).toEqual([
      BANK_REFUND_VOIDS_ANCHOR,
      ...STUCK_STATE_ROW_ANCHORS,
      ...STUCK_STATE_MONEY_ROW_ANCHORS,
    ]);
    expect(adminAnchorHref("stuck-states", BANK_REFUND_VOIDS_ANCHOR)).toBe(
      `${adminHref("stuck-states")}#bank-refund-voids`,
    );
  });
});

/** Every retired source URL, each with the retired page it belongs to. */
const RETIRED_SOURCES = ADMIN_RETIRED_PAGES.flatMap((retired) =>
  retiredAdminPageSources(retired).map((source) => ({ source, retired })),
);

describe("retired pages", () => {
  it("are the five merges the owner approved on #4468, then the four redirect-only pages (C18 #4815)", () => {
    expect(
      ADMIN_RETIRED_PAGES.map(({ oldPath, alsoFrom, mergedInto, tab, anchor }) => ({
        oldPath,
        alsoFrom,
        mergedInto,
        tab,
        anchor,
      })),
    ).toEqual([
      { oldPath: "/admin/family-suggestions", alsoFrom: undefined, mergedInto: "family-groups", tab: "suggestions", anchor: undefined },
      { oldPath: "/admin/membership-cancellation", alsoFrom: undefined, mergedInto: "membership-cancellations", tab: "settings", anchor: undefined },
      { oldPath: "/admin/setup/cancellation", alsoFrom: undefined, mergedInto: "membership-cancellations", tab: "settings", anchor: undefined },
      { oldPath: "/admin/setup/booking-rules", alsoFrom: undefined, mergedInto: "bookings-setup", tab: undefined, anchor: undefined },
      { oldPath: "/admin/setup/integrations", alsoFrom: undefined, mergedInto: "health", tab: undefined, anchor: "integration-readiness" },
      // Each redirect-only page's hub URL, which it had while it was a page.
      { oldPath: "/admin/fee-configuration", alsoFrom: ["/admin/rules/fee-configuration"], mergedInto: "fees", tab: undefined, anchor: undefined },
      { oldPath: "/admin/booking-approvals", alsoFrom: ["/admin/booking-desk/booking-approvals"], mergedInto: "booking-requests", tab: "approvals", anchor: undefined },
      { oldPath: "/admin/booking-change-requests", alsoFrom: ["/admin/booking-desk/booking-change-requests"], mergedInto: "booking-requests", tab: "changes", anchor: undefined },
      { oldPath: "/admin/display/settings", alsoFrom: ["/admin/lodge-ops/display/settings"], mergedInto: "display-devices", tab: undefined, anchor: undefined },
    ]);
    // Each alias is its page's hub path as it stood: the old path, kept under its hub's prefix.
    for (const retired of ADMIN_RETIRED_PAGES) {
      const hub = ADMIN_HUBS.find((candidate) => candidate.key === getAdminPage(retired.mergedInto).hub)!;
      for (const alias of retired.alsoFrom ?? []) {
        expect(alias, retired.oldPath).toBe(`${hubRoot(hub.prefix)}${retired.oldPath.slice("/admin".length)}`);
      }
    }
  });

  it("have no page left on disk, at or beneath any of their source URLs", () => {
    expect(RETIRED_SOURCES).toHaveLength(13);
    const left = RETIRED_SOURCES.flatMap(({ source }) =>
      ON_DISK_PAGE_PATHS.filter((page) => pathCovers(source, page)).map((page) => `${source}: ${page}`),
    );
    expect(left).toEqual([]);
  });

  it("are merged into a page with its tab or anchor, and used by no registered page", () => {
    const drift = ADMIN_RETIRED_PAGES.flatMap((retired) => {
      const target = ADMIN_PAGES.find((page) => page.id === retired.mergedInto);
      if (!target) return [`${retired.oldPath}: no page ${retired.mergedInto}`];
      return [
        ...(retired.tab === undefined || target.tabs.includes(retired.tab)
          ? []
          : [`${retired.oldPath}: ${target.id} has no tab ${retired.tab}`]),
        ...(retired.anchor === undefined || target.anchors.includes(retired.anchor)
          ? []
          : [`${retired.oldPath}: ${target.id} has no anchor ${retired.anchor}`]),
        ...retiredAdminPageSources(retired).flatMap((source) =>
          ADMIN_PAGES.filter((page) =>
            [page.oldPath, page.hubPath].some((p) => pathCovers(source, p)),
          ).map((page) => `${source}: still ${page.id}'s path`),
        ),
      ];
    });
    expect(drift).toEqual([]);
  });

  it("refuse an alias a page still uses, a source listed twice, and a destination that would chain", () => {
    const base: AdminRetiredPage = {
      oldPath: "/admin/zz-retired",
      alsoFrom: ["/admin/finance/zz-retired"],
      label: "Retired",
      mergedInto: "payments",
    };
    expect(() => buildAdminUrlRules(false, ADMIN_PAGES, [base])).not.toThrow();
    expect(() => buildAdminUrlRules(true, ADMIN_PAGES, [base])).not.toThrow();
    // An alias is checked exactly as the old path is.
    expect(() =>
      buildAdminUrlRules(true, ADMIN_PAGES, [{ ...base, alsoFrom: ["/admin/finance/payments"] }]),
    ).toThrow(/retired \/admin\/finance\/payments is still payments's path/);
    expect(() =>
      buildAdminUrlRules(true, ADMIN_PAGES, [{ ...base, alsoFrom: ["/admin/finance/zz/[id]"] }]),
    ).toThrow(/is dynamic/);
    // The same URL twice, within one retired page or across two.
    expect(() =>
      buildAdminUrlRules(false, ADMIN_PAGES, [{ ...base, alsoFrom: ["/admin/zz-retired"] }]),
    ).toThrow(/retired \/admin\/zz-retired is listed twice/);
    expect(() =>
      buildAdminUrlRules(false, ADMIN_PAGES, [
        base,
        { oldPath: "/admin/zz-other", alsoFrom: ["/admin/finance/zz-retired"], label: "Other", mergedInto: "payments" },
      ]),
    ).toThrow(/retired \/admin\/finance\/zz-retired is listed twice/);
    // A destination another rule redirects again. Off, a moved dynamic page's
    // hub pattern `/admin/hh/zz/:id` would claim the unmoved target's old URL.
    const page = (id: string, oldPath: string, hubPath: string, moved: boolean): AdminHubPage => ({
      id,
      label: id,
      hub: "finance",
      oldPath,
      hubPath,
      area: "finance",
      admission: "area",
      flags: [],
      kind: id === "zz-detail" ? "detail" : "page",
      fullAdminOnly: false,
      keywords: [],
      tabs: [],
      anchors: [],
      moved,
    });
    const chained = [
      page("zz-detail", "/admin/zz/[id]", "/admin/hh/zz/[id]", true),
      page("zz-target", "/admin/hh/zz/target", "/admin/finance/hh/zz/target", false),
    ];
    const retired: AdminRetiredPage = { oldPath: "/admin/zz-old", label: "Old", mergedInto: "zz-target" };
    expect(() => buildAdminUrlRules(false, chained, [retired])).toThrow(
      /retired \/admin\/zz-old would chain: \/admin\/hh\/zz\/target is redirected again by \/admin\/hh\/zz\/:id/,
    );
    // Live, the hub pattern is no longer a source, so the same registry is one hop.
    expect(() => buildAdminUrlRules(true, chained, [retired])).not.toThrow();
  });

  it("refuse a dynamic path, a path a page still uses, and an unknown destination", () => {
    const base: AdminRetiredPage = {
      oldPath: "/admin/zz-retired",
      label: "Retired",
      mergedInto: "payments",
    };
    expect(() => buildAdminUrlRules(false, ADMIN_PAGES, [base])).not.toThrow();
    expect(() =>
      buildAdminUrlRules(false, ADMIN_PAGES, [{ ...base, oldPath: "/admin/zz-retired/[id]" }]),
    ).toThrow(/is dynamic/);
    expect(() =>
      buildAdminUrlRules(false, ADMIN_PAGES, [{ ...base, oldPath: "/admin/payments" }]),
    ).toThrow(/still payments's path/);
    // A page beneath it would be redirected away too.
    expect(() =>
      buildAdminUrlRules(false, ADMIN_PAGES, [{ ...base, oldPath: "/admin/members" }]),
    ).toThrow(/still members's path/);
    expect(() =>
      buildAdminUrlRules(false, ADMIN_PAGES, [{ ...base, mergedInto: "no-such-page" }]),
    ).toThrow(/unknown no-such-page/);
    expect(() =>
      buildAdminUrlRules(false, ADMIN_PAGES, [{ ...base, tab: "settings" }]),
    ).toThrow(/payments has no "settings" tab/);
  });

  it("are redirected ahead of a moved page whose pattern would claim them", async () => {
    // A retired static path beside a moved dynamic page: once live, the moved
    // page's `/admin/zz/:id` redirect matches `/admin/zz/old` too, so the
    // retired rule must come first to win.
    const zz: AdminHubPage = {
      id: "zz-detail",
      label: "ZZ",
      hub: "finance",
      oldPath: "/admin/zz/[id]",
      hubPath: "/admin/finance/zz/[id]",
      area: "finance",
      admission: "area",
      flags: [],
      kind: "detail",
      fullAdminOnly: false,
      keywords: [],
      tabs: [],
      anchors: [],
      moved: true,
    };
    const payments = ADMIN_PAGES.find((page) => page.id === "payments")!;
    const retired: AdminRetiredPage = { oldPath: "/admin/zz/old", label: "Old", mergedInto: "payments" };
    const rules = buildAdminUrlRules(true, [payments, zz], [retired]);
    // Payments has moved (C5 #4802), so live, its content is served at the hub URL.
    expect(payments.moved).toBe(true);
    await expect(resolveThrough(rules, "/admin/zz/old")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/finance/payments",
    });
    // Off, the retired redirect goes to the old URL, where Payments is served.
    await expect(
      resolveThrough(buildAdminUrlRules(false, [payments, zz], [retired]), "/admin/zz/old"),
    ).resolves.toEqual({ kind: "redirect", status: 307, url: "/admin/payments" });
    await expect(resolveThrough(rules, "/admin/zz/x1")).resolves.toEqual({
      kind: "redirect",
      status: 307,
      url: "/admin/finance/zz/x1",
    });
  });

  it.each([false, true])(
    "each redirects once, temporarily for now, to its tab, query kept (live=%s)",
    async (live) => {
      await expect(walkRegistry(ADMIN_PAGES, live)).resolves.toEqual([]);
    },
  );

  it.each([false, true])(
    "keeps the three retired setup URLs one hop and first, now that setup has moved (C12 part 1 #4809, live=%s)",
    async (live) => {
      const rules = buildAdminUrlRules(live);
      const retiredSetup = ADMIN_RETIRED_PAGES.filter((retired) =>
        retired.oldPath.startsWith("/admin/setup/"),
      ).map((retired) => retired.oldPath);
      expect(retiredSetup.sort()).toEqual([
        "/admin/setup/booking-rules",
        "/admin/setup/cancellation",
        "/admin/setup/integrations",
      ]);
      // Each is matched before `/admin/setup`'s own rule, whose pattern is exact.
      const setupRule = rules.redirects.findIndex(
        (rule) => rule.source === (live ? "/admin/setup" : "/admin/settings/setup"),
      );
      expect(setupRule).toBeGreaterThan(-1);
      for (const oldPath of retiredSetup) {
        expect(rules.redirects.findIndex((rule) => rule.source === oldPath)).toBeLessThan(setupRule);
      }
      await expect(resolveThrough(rules, "/admin/setup/booking-rules?x=1")).resolves.toEqual({
        kind: "redirect",
        status: 307,
        url: live ? "/admin/rules/bookings-setup?x=1" : "/admin/bookings-setup?x=1",
      });
      // Nothing is served beneath the moved setup directory at a retired name:
      // no rewrite captures a retired URL, even with the redirects taken away,
      // and the hub-side spelling of one is answered by no rule at all.
      for (const oldPath of retiredSetup) {
        await expect(resolveThrough(rules, oldPath, "rewrites"), oldPath).resolves.toEqual({ kind: "none" });
        const hubSide = oldPath.replace(/^\/admin\/setup\//, "/admin/settings/setup/");
        await expect(resolveThrough(rules, hubSide), hubSide).resolves.toEqual({ kind: "none" });
      }
    },
  );

  it.each([false, true])(
    "each goes straight to its destination's hub path once that page has moved (live=%s)",
    async (live) => {
      const targets = new Set<string>(ADMIN_RETIRED_PAGES.map((retired) => retired.mergedInto));
      const pages = ADMIN_PAGES.map((page) => ({ ...page, moved: targets.has(page.id) }));
      await expect(walkRegistry(pages, live)).resolves.toEqual([]);
      const destinations = buildAdminUrlRules(live, pages)
        .redirects.filter((rule) => ADMIN_RETIRED_PAGES.some((retired) => retired.oldPath === rule.source))
        .map((rule) => rule.destination);
      expect(destinations).toContain(
        live ? "/admin/membership/family-groups?tab=suggestions" : "/admin/family-groups?tab=suggestions",
      );
      expect(destinations).toContain(
        live ? "/admin/system/health#integration-readiness" : "/admin/health#integration-readiness",
      );
      expect(destinations).toContain(live ? "/admin/rules/bookings-setup" : "/admin/bookings-setup");
    },
  );

  /**
   * No dead links: no source file names a retired URL, comments aside. The
   * registry's retired list and the suites that prove its redirects are the
   * only places that may, and say why.
   */
  it("are linked from nowhere in the code", () => {
    const ALLOWED: Record<string, string> = {
      "src/lib/admin-hubs/retired.ts": "the retired list itself",
      "src/lib/__tests__/admin-hubs-registry.test.ts": "this suite",
      "src/lib/__tests__/next-config-admin-hub-urls.test.ts": "the redirects through the real config",
      "src/lib/__tests__/admin-route-area-matrix.test.ts": "the retired pages' former areas",
      "src/lib/__tests__/admin-hub-route-parity.test.ts": "main's oracle, verbatim",
      "src/lib/__tests__/fee-configuration-redirect.test.ts": "C18: both Fee Configuration addresses, one hop through the real config",
      "src/lib/__tests__/booking-requests-stub-redirect.test.ts": "C18: both addresses of each Bookings tab, one hop through the real config",
      "src/lib/__tests__/admin-display-settings-redirect.test.ts": "C18: both Display Settings addresses, one hop through the real config",
      "src/lib/__tests__/admin-sidebar.test.tsx": "a legacy input: the old sidebar never links Fee Configuration",
      "src/lib/__tests__/fees-consolidated-access.test.ts": "a legacy input: Fee Configuration is not the fee console's path",
    };
    const retiredPattern = new RegExp(
      `(?<![\\w/-])(?:${RETIRED_SOURCES.map(({ source }) =>
        source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ).join("|")})(?![\\w-])`,
    );
    // Non-vacuous: the pattern sees a retired URL, and not the API that shares a name.
    expect(retiredPattern.test(`href: "/admin/family-suggestions"`)).toBe(true);
    expect(retiredPattern.test(`fetch("/admin/setup/booking-rules?x=1")`)).toBe(true);
    expect(retiredPattern.test(`goto("/admin/booking-desk/booking-approvals")`)).toBe(true);
    expect(retiredPattern.test(`fetch("/api/admin/family-suggestions")`)).toBe(false);
    expect(retiredPattern.test(`fetch("/api/admin/fee-configuration")`)).toBe(false);
    expect(retiredPattern.test(`"/admin/membership-cancellations"`)).toBe(false);

    const SOURCE_FILE = /\.(?:ts|tsx|mts|js|mjs)$/;
    const walk = (dir: string): string[] => {
      const abs = path.join(process.cwd(), dir);
      if (!fs.existsSync(abs)) return [];
      return fs.readdirSync(abs, { withFileTypes: true }).flatMap((entry) => {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : walk(rel);
        }
        return SOURCE_FILE.test(entry.name) ? [rel] : [];
      });
    };
    const files = ["src", "e2e", "scripts"].flatMap(walk);
    expect(files.length).toBeGreaterThan(1000);
    const linking = files.filter(
      (file) =>
        !(file in ALLOWED) &&
        retiredPattern.test(stripComments(fs.readFileSync(path.join(process.cwd(), file), "utf8"))),
    );
    expect(linking).toEqual([]);
  }, CENSUS_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------
// URL rules, resolved through Next's own config pipeline: the real
// `loadCustomRoutes()` (which refuses a rule Next would refuse) and the real
// path matching and destination substitution.
// ---------------------------------------------------------------------------

type Outcome =
  | { kind: "redirect"; status: number; url: string }
  | { kind: "rewrite"; url: string }
  | { kind: "none" };

async function resolveThrough(
  rules: AdminUrlRules,
  url: string,
  only: "all" | "rewrites" = "all",
): Promise<Outcome> {
  const nextConfig: NextConfig = {
    redirects: async () => (only === "all" ? rules.redirects : []),
    rewrites: async () => ({
      beforeFiles: rules.rewrites.beforeFiles,
      afterFiles: [],
      fallback: [],
    }),
  };
  const response = await unstable_getResponseFromNextConfig({
    url: `https://example.org${url}`,
    nextConfig,
  });
  const redirect = getRedirectUrl(response);
  if (redirect) {
    return { kind: "redirect", status: response.status, url: canonicalUrl(redirect) };
  }
  if (isRewrite(response)) {
    return { kind: "rewrite", url: canonicalUrl(getRewrittenUrl(response)!) };
  }
  return { kind: "none" };
}

/**
 * Path plus query, the query re-serialised. Both sides of every comparison
 * below go through it (`INV-SSOT-002`): the testing util re-encodes a query
 * (`%20` comes back as `+`), which is the same query, not a lost one.
 */
function canonicalUrl(url: string): string {
  const parsed = new URL(url, "https://example.org");
  const search = new URLSearchParams(parsed.search).toString();
  return search ? `${parsed.pathname}?${search}` : parsed.pathname;
}

const QUERY = "?tab=approvals&q=a%20b";

/**
 * Walks one page's URLs through the rules, the way a browser and Next would:
 * follow a redirect once, then apply rewrites. Fails on a chain (a redirect to
 * a redirect), a loop, a rewrite that is rewritten again, a lost query, or a
 * page ending up served from the wrong file.
 */
async function walkPage(rules: AdminUrlRules, page: AdminHubPage, live: boolean) {
  const oldUrl = concrete(page.oldPath);
  const hubUrl = concrete(page.hubPath);
  const problems: string[] = [];
  const expectOutcome = (label: string, actual: Outcome, expected: Outcome) => {
    if (expected.kind !== "none") {
      expected = { ...expected, url: canonicalUrl(expected.url) };
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      problems.push(`${page.id} ${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
    }
  };

  // Not moved, or nowhere to move to (Home's dashboard is its hub's root).
  if (!page.moved || hubUrl === oldUrl) {
    expectOutcome("old URL", await resolveThrough(rules, oldUrl + QUERY), { kind: "none" });
    if (hubUrl !== oldUrl) {
      expectOutcome("hub URL", await resolveThrough(rules, hubUrl + QUERY), { kind: "none" });
    }
    return problems;
  }

  if (live) {
    expectOutcome("old URL", await resolveThrough(rules, oldUrl + QUERY), {
      kind: "redirect",
      status: 307,
      url: hubUrl + QUERY,
    });
    expectOutcome("hub URL", await resolveThrough(rules, hubUrl + QUERY), { kind: "none" });
    return problems;
  }

  // Off: the hub URL bounces to the old URL once, and the old URL is served
  // from the moved file without a second redirect.
  expectOutcome("hub URL", await resolveThrough(rules, hubUrl + QUERY), {
    kind: "redirect",
    status: 307,
    url: oldUrl + QUERY,
  });
  expectOutcome("old URL", await resolveThrough(rules, oldUrl + QUERY), {
    kind: "rewrite",
    url: hubUrl + QUERY,
  });
  // `beforeFiles` keeps applying later rules to a rewritten path, so the
  // rewritten URL must match no rewrite of its own.
  expectOutcome(
    "rewritten URL",
    await resolveThrough(rules, hubUrl + QUERY, "rewrites"),
    { kind: "none" },
  );
  return problems;
}

/**
 * Walks each of a retired page's URLs (its old path and every `alsoFrom`,
 * C18 #4815) through the rules: one redirect (a 307 until
 * the release after S1, see `AdminUrlRedirect`),
 * straight to where its destination is SERVED in this state (the old path,
 * rewritten to the moved file, while off; the hub path once on), at its tab
 * and section, the request's query kept and its `tab` overridden; and the
 * destination is then not redirected again.
 *
 * The testing util writes a destination's fragment BEFORE the query it
 * appends (`${newUrl}?${search}`); Next's server writes them in order
 * (`next-config-admin-hub-urls.test.ts` replays its steps). So a query found
 * inside the fragment is read back as the query.
 */
async function walkRetired(
  rules: AdminUrlRules,
  retired: AdminRetiredPage,
  pages: readonly AdminHubPage[],
  live: boolean,
): Promise<string[]> {
  const problems: string[] = [];
  for (const source of retiredAdminPageSources(retired)) {
    problems.push(...(await walkRetiredSource(rules, retired, source, pages, live)));
  }
  return problems;
}

/** `walkRetired` for one of a retired page's source URLs. */
async function walkRetiredSource(
  rules: AdminUrlRules,
  retired: AdminRetiredPage,
  source: string,
  pages: readonly AdminHubPage[],
  live: boolean,
) {
  const target = pages.find((page) => page.id === retired.mergedInto)!;
  const served = concrete(live && target.moved ? target.hubPath : target.oldPath);
  const query = new URLSearchParams(QUERY);
  if (retired.tab !== undefined) query.set("tab", retired.tab);
  const expected = {
    status: 307,
    url: canonicalUrl(`${served}?${query}`),
    hash: retired.anchor === undefined ? "" : `#${retired.anchor}`,
  };

  const response = await unstable_getResponseFromNextConfig({
    url: `https://example.org${source}${QUERY}`,
    nextConfig: {
      redirects: async () => rules.redirects,
      rewrites: async () => ({ beforeFiles: rules.rewrites.beforeFiles, afterFiles: [], fallback: [] }),
    },
  });
  const location = getRedirectUrl(response);
  const problems: string[] = [];
  if (!location) return [`${source}: not redirected`];
  const parsed = new URL(location, "https://example.org");
  const [hash, misplaced = ""] = parsed.hash.split("?");
  const search = [parsed.search.slice(1), misplaced].filter(Boolean).join("&");
  const actual = {
    status: response.status,
    url: canonicalUrl(`${parsed.pathname}${search ? `?${search}` : ""}`),
    hash: hash ?? "",
  };
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    problems.push(`${source}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  }
  const next = await resolveThrough(rules, actual.url);
  if (next.kind === "redirect") problems.push(`${source}: a chain, on to ${next.url}`);
  return problems;
}

async function walkRegistry(
  pages: readonly AdminHubPage[],
  live: boolean,
  retiredPages: readonly AdminRetiredPage[] = ADMIN_RETIRED_PAGES,
) {
  const rules = buildAdminUrlRules(live, pages, retiredPages);
  const problems: string[] = [];
  for (const page of pages) problems.push(...(await walkPage(rules, page, live)));
  for (const retired of retiredPages) {
    problems.push(...(await walkRetired(rules, retired, pages, live)));
  }
  return problems;
}

describe("buildAdminUrlRules", () => {
  it("returns the retired redirects and the Website, Finance, Rules, Help & system, Messages, Bookings, Members, Lodge and Club settings pages' move rules", () => {
    // C4 (#4801) moved the Website pages under `/admin/website`, C5 (#4802)
    // the Finance pages under `/admin/finance`, C6 (#4803) the Fees & booking
    // rules pages under `/admin/rules`, C7 (#4804) the Help & system pages
    // under `/admin/system`, C8 (#4805) the Messages & email pages under
    // `/admin/messages`, C9 (#4806) the Members pages under `/admin/membership`,
    // C10 (#4807) the Bookings pages under `/admin/booking-desk` and C11
    // (#4808) the Lodge pages under `/admin/lodge-ops`, and C12 (#4809) the
    // Club settings pages under `/admin/settings`: part 1 the setup pages and
    // the four setup wizards, part 2 the other nine. Off: each hub URL
    // redirects to the old URL, and a
    // beforeFiles rewrite serves the old URL from the moved file. On: the old
    // URL redirects to the hub URL, and there are no rewrites. Retired pages
    // still come first. Bookings Setup, System Health, and the three retired
    // pages whose destinations are Members pages, follow the live flag once
    // that destination has moved: one hop, straight to the hub URL while on,
    // and the old URL while off.
    const retiredRedirects = (live: boolean) => [
      {
        source: "/admin/family-suggestions",
        destination: live
          ? "/admin/membership/family-groups?tab=suggestions"
          : "/admin/family-groups?tab=suggestions",
        permanent: false,
      },
      {
        source: "/admin/membership-cancellation",
        destination: live
          ? "/admin/membership/membership-cancellations?tab=settings"
          : "/admin/membership-cancellations?tab=settings",
        permanent: false,
      },
      {
        source: "/admin/setup/cancellation",
        destination: live
          ? "/admin/membership/membership-cancellations?tab=settings"
          : "/admin/membership-cancellations?tab=settings",
        permanent: false,
      },
      {
        source: "/admin/setup/booking-rules",
        destination: live ? "/admin/rules/bookings-setup" : "/admin/bookings-setup",
        permanent: false,
      },
      {
        source: "/admin/setup/integrations",
        destination: live
          ? "/admin/system/health#integration-readiness"
          : "/admin/health#integration-readiness",
        permanent: false,
      },
      // C18 (#4815): each redirect-only page's old URL and its former hub URL,
      // both to where its destination is served. A tab is named even when it
      // is the page's first, so it overrides the one an old link carried.
      ...[
        ["/admin/fee-configuration", "/admin/rules/fee-configuration", "/admin/rules/fees", "/admin/fees"],
        [
          "/admin/booking-approvals",
          "/admin/booking-desk/booking-approvals",
          "/admin/booking-desk/booking-requests?tab=approvals",
          "/admin/booking-requests?tab=approvals",
        ],
        [
          "/admin/booking-change-requests",
          "/admin/booking-desk/booking-change-requests",
          "/admin/booking-desk/booking-requests?tab=changes",
          "/admin/booking-requests?tab=changes",
        ],
        [
          "/admin/display/settings",
          "/admin/lodge-ops/display/settings",
          "/admin/lodge-ops/display/devices",
          "/admin/display/devices",
        ],
      ].flatMap(([oldPath, alias, on, off]) =>
        [oldPath!, alias!].map((source) => ({ source, destination: live ? on! : off!, permanent: false })),
      ),
    ];
    // Static paths in old-path order, then the dynamic pages, fewest
    // dynamic segments first, their `[name]` segments as Next's `:name`.
    const staticMoves = [
      ["/admin/access-roles", "/admin/settings/access-roles"],
      ["/admin/age-tier-settings", "/admin/rules/age-tier-settings"],
      ["/admin/ai-assistant", "/admin/system/ai-assistant"],
      ["/admin/ai-connections", "/admin/system/ai-connections"],
      ["/admin/ai-diagnostics", "/admin/system/ai-diagnostics"],
      ["/admin/alpine-server/setup", "/admin/settings/alpine-server/setup"],
      ["/admin/appearance", "/admin/website/appearance"],
      ["/admin/appearance/identity", "/admin/website/appearance/identity"],
      ["/admin/audit-log", "/admin/system/audit-log"],
      ["/admin/background-jobs", "/admin/system/background-jobs"],
      ["/admin/backups", "/admin/system/backups"],
      ["/admin/backups/setup", "/admin/system/backups/setup"],
      ["/admin/bed-allocation", "/admin/booking-desk/bed-allocation"],
      ["/admin/book", "/admin/booking-desk/book"],
      ["/admin/booking-import", "/admin/booking-desk/booking-import"],
      ["/admin/booking-messages", "/admin/messages/booking-messages"],
      ["/admin/booking-policies", "/admin/rules/booking-policies"],
      ["/admin/booking-policies/adult-member-hosting", "/admin/rules/booking-policies/adult-member-hosting"],
      ["/admin/booking-policies/cancellation", "/admin/rules/booking-policies/cancellation"],
      ["/admin/booking-policies/group-discount", "/admin/rules/booking-policies/group-discount"],
      ["/admin/booking-policies/minimum-stay", "/admin/rules/booking-policies/minimum-stay"],
      ["/admin/booking-policies/periods", "/admin/rules/booking-policies/periods"],
      ["/admin/booking-policies/public-requests", "/admin/rules/booking-policies/public-requests"],
      ["/admin/booking-requests", "/admin/booking-desk/booking-requests"],
      ["/admin/bookings", "/admin/booking-desk/bookings"],
      ["/admin/bookings-setup", "/admin/rules/bookings-setup"],
      ["/admin/calendar", "/admin/lodge-ops/calendar"],
      ["/admin/chores", "/admin/lodge-ops/chores"],
      ["/admin/club-format", "/admin/settings/club-format"],
      ["/admin/club-time", "/admin/settings/club-time"],
      ["/admin/committee", "/admin/membership/committee"],
      ["/admin/communications", "/admin/messages/communications"],
      ["/admin/config-transfer", "/admin/settings/config-transfer"],
      ["/admin/deletion-requests", "/admin/membership/deletion-requests"],
      ["/admin/display", "/admin/lodge-ops/display"],
      ["/admin/display/builder", "/admin/lodge-ops/display/builder"],
      ["/admin/display/devices", "/admin/lodge-ops/display/devices"],
      ["/admin/display/layouts", "/admin/lodge-ops/display/layouts"],
      ["/admin/display/preview", "/admin/lodge-ops/display/preview"],
      ["/admin/display/reference", "/admin/lodge-ops/display/reference"],
      ["/admin/display/setup", "/admin/lodge-ops/display/setup"],
      ["/admin/display/templates", "/admin/lodge-ops/display/templates"],
      ["/admin/email-deliverability", "/admin/system/email-deliverability"],
      ["/admin/email-messages", "/admin/messages/email-messages"],
      ["/admin/environment", "/admin/settings/environment"],
      ["/admin/family-groups", "/admin/membership/family-groups"],
      ["/admin/fees", "/admin/rules/fees"],
      ["/admin/food-orders", "/admin/lodge-ops/food-orders"],
      ["/admin/google/setup", "/admin/settings/google/setup"],
      ["/admin/gst", "/admin/finance/gst"],
      ["/admin/health", "/admin/system/health"],
      ["/admin/hut-leaders", "/admin/lodge-ops/hut-leaders"],
      ["/admin/image-manager", "/admin/website/image-manager"],
      ["/admin/induction", "/admin/membership/induction"],
      ["/admin/induction/settings", "/admin/membership/induction/settings"],
      ["/admin/integrations", "/admin/settings/integrations"],
      ["/admin/internet-banking", "/admin/finance/internet-banking"],
      ["/admin/issue-reports", "/admin/system/issue-reports"],
      ["/admin/lockers", "/admin/lodge-ops/lockers"],
      ["/admin/lodge", "/admin/lodge-ops/lodge"],
      ["/admin/lodge-instructions", "/admin/lodge-ops/lodge-instructions"],
      ["/admin/lodges", "/admin/lodge-ops/lodges"],
      ["/admin/maintenance-reports", "/admin/lodge-ops/maintenance-reports"],
      ["/admin/member-applications", "/admin/membership/member-applications"],
      ["/admin/member-fields", "/admin/membership/member-fields"],
      ["/admin/members", "/admin/membership/members"],
      ["/admin/membership-cancellations", "/admin/membership/membership-cancellations"],
      ["/admin/membership-setup", "/admin/membership/membership-setup"],
      ["/admin/membership-types", "/admin/membership/membership-types"],
      ["/admin/message-board", "/admin/messages/message-board"],
      ["/admin/modules", "/admin/settings/modules"],
      ["/admin/mountain-conditions", "/admin/website/mountain-conditions"],
      ["/admin/notices", "/admin/messages/notices"],
      ["/admin/notices/new", "/admin/messages/notices/new"],
      ["/admin/notification-recipients", "/admin/messages/notification-recipients"],
      ["/admin/notification-rules", "/admin/messages/notification-rules"],
      ["/admin/notifications", "/admin/messages/notifications"],
      ["/admin/page-content", "/admin/website/page-content"],
      ["/admin/payments", "/admin/finance/payments"],
      ["/admin/privacy-retention", "/admin/settings/privacy-retention"],
      ["/admin/promo-codes", "/admin/rules/promo-codes"],
      ["/admin/refund-requests", "/admin/finance/refund-requests"],
      ["/admin/reports", "/admin/finance/reports"],
      ["/admin/rooms-beds", "/admin/lodge-ops/rooms-beds"],
      ["/admin/roster", "/admin/lodge-ops/roster"],
      ["/admin/seasons", "/admin/rules/seasons"],
      ["/admin/security", "/admin/settings/security"],
      ["/admin/setup", "/admin/settings/setup"],
      ["/admin/setup/finance", "/admin/settings/setup/finance"],
      ["/admin/setup/foundations", "/admin/settings/setup/foundations"],
      ["/admin/site-banners", "/admin/website/site-banners"],
      ["/admin/site-content", "/admin/website/site-content"],
      ["/admin/site-style", "/admin/website/site-style"],
      ["/admin/stripe/setup", "/admin/settings/stripe/setup"],
      ["/admin/stuck-states", "/admin/system/stuck-states"],
      ["/admin/subscription-categories", "/admin/membership/subscription-categories"],
      ["/admin/subscription-lockout", "/admin/membership/subscription-lockout"],
      ["/admin/subscriptions", "/admin/finance/subscriptions"],
      ["/admin/testing/route-error", "/admin/system/testing/route-error"],
      ["/admin/video-meetings/setup", "/admin/settings/video-meetings/setup"],
      ["/admin/waitlist", "/admin/booking-desk/waitlist"],
      ["/admin/work-parties", "/admin/lodge-ops/work-parties"],
      ["/admin/xero", "/admin/finance/xero"],
      ["/admin/xero/member-grouping", "/admin/finance/xero/member-grouping"],
      ["/admin/xero/setup", "/admin/finance/xero/setup"],
      ["/admin/xero/unallocated-payments", "/admin/finance/xero/unallocated-payments"],
    ] as const;
    const bookingImportBatch = ["/admin/booking-import/[id]", "/admin/booking-desk/booking-import/[id]"] as const;
    const inductionPrint = ["/admin/induction/[id]/print", "/admin/membership/induction/[id]/print"] as const;
    const rosterPrint = ["/admin/roster/[date]/print", "/admin/lodge-ops/roster/[date]/print"] as const;
    const lodgePages = (["", "/central-lodge", "/display", "/roster", "/setup"] as const).map(
      (rest) => [`/admin/lodges/[id]${rest}`, `/admin/lodge-ops/lodges/[id]${rest}`] as const,
    );
    const memberDetail = ["/admin/members/[id]", "/admin/membership/members/[id]"] as const;
    const memberMerge = ["/admin/members/[id]/merge", "/admin/membership/members/[id]/merge"] as const;
    const noticeDetail = ["/admin/notices/[id]", "/admin/messages/notices/[id]"] as const;
    const xeroRecord = [
      "/admin/xero/records/[localModel]/[localId]",
      "/admin/finance/xero/records/[localModel]/[localId]",
    ] as const;
    expect(
      ADMIN_PAGES.filter((page) => page.moved)
        .map((page) => [page.oldPath, page.hubPath])
        .sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual(
      [...staticMoves, bookingImportBatch, inductionPrint, ...lodgePages, memberDetail, memberMerge, noticeDetail, rosterPrint, xeroRecord].sort((a, b) =>
        a[0].localeCompare(b[0]),
      ),
    );
    const moves = [
      ...staticMoves,
      ["/admin/booking-import/:id", "/admin/booking-desk/booking-import/:id"],
      ["/admin/induction/:id/print", "/admin/membership/induction/:id/print"],
      ["/admin/lodges/:id", "/admin/lodge-ops/lodges/:id"],
      ["/admin/lodges/:id/central-lodge", "/admin/lodge-ops/lodges/:id/central-lodge"],
      ["/admin/lodges/:id/display", "/admin/lodge-ops/lodges/:id/display"],
      ["/admin/lodges/:id/roster", "/admin/lodge-ops/lodges/:id/roster"],
      ["/admin/lodges/:id/setup", "/admin/lodge-ops/lodges/:id/setup"],
      ["/admin/members/:id", "/admin/membership/members/:id"],
      ["/admin/members/:id/merge", "/admin/membership/members/:id/merge"],
      ["/admin/notices/:id", "/admin/messages/notices/:id"],
      ["/admin/roster/:date/print", "/admin/lodge-ops/roster/:date/print"],
      [
        "/admin/xero/records/:localModel/:localId",
        "/admin/finance/xero/records/:localModel/:localId",
      ],
    ] as const;
    const off = moves.map(([oldUrl, hubUrl]) => ({
      source: hubUrl,
      destination: oldUrl,
      permanent: false as const,
    }));
    const on = moves.map(([oldUrl, hubUrl]) => ({
      source: oldUrl,
      destination: hubUrl,
      permanent: false as const,
    }));
    const beforeFiles = moves.map(([oldUrl, hubUrl]) => ({
      source: oldUrl,
      destination: hubUrl,
    }));
    expect(buildAdminUrlRules(false)).toEqual({
      redirects: [...retiredRedirects(false), ...off],
      rewrites: { beforeFiles },
    });
    expect(buildAdminUrlRules(true)).toEqual({
      redirects: [...retiredRedirects(true), ...on],
      rewrites: { beforeFiles: [] },
    });
    expect(buildAdminUrlRules(false, ADMIN_PAGES, [])).toEqual({
      redirects: off,
      rewrites: { beforeFiles },
    });
  });

  const synthetic: AdminHubPage = {
    id: "synthetic",
    label: "Synthetic",
    hub: "synthetic-hub",
    oldPath: "/admin/synthetic/[id]",
    hubPath: "/admin/synthetic-hub/synthetic/[id]",
    area: "support",
    admission: "area",
    flags: [],
    kind: "detail",
    fullAdminOnly: false,
    keywords: [],
    tabs: [],
    anchors: [],
    moved: true,
  };

  it("builds a moved page's rules in each state", () => {
    expect(buildAdminUrlRules(false, [synthetic], [])).toEqual({
      redirects: [
        {
          source: "/admin/synthetic-hub/synthetic/:id",
          destination: "/admin/synthetic/:id",
          permanent: false,
        },
      ],
      rewrites: {
        beforeFiles: [
          { source: "/admin/synthetic/:id", destination: "/admin/synthetic-hub/synthetic/:id" },
        ],
      },
    });
    expect(buildAdminUrlRules(true, [synthetic], [])).toEqual({
      redirects: [
        {
          source: "/admin/synthetic/:id",
          destination: "/admin/synthetic-hub/synthetic/:id",
          permanent: false,
        },
      ],
      rewrites: { beforeFiles: [] },
    });
  });

  it.each([false, true])(
    "resolves a synthetic moved page with no loop or chain, query kept (live=%s)",
    async (live) => {
      await expect(walkRegistry([synthetic], live, [])).resolves.toEqual([]);
    },
  );

  it("never redirects a page whose hub path is its old path", () => {
    const dashboard = ADMIN_PAGES.find((page) => page.id === "dashboard")!;
    const moved = { ...dashboard, moved: true };
    expect(buildAdminUrlRules(true, [moved], []).redirects).toEqual([]);
    expect(buildAdminUrlRules(false, [moved], []).redirects).toEqual([]);
  });

  it.each([false, true])(
    "refuses moving a dynamic page without the static sibling its pattern captures, either way round (live=%s)",
    (live) => {
      const moveOnly = (ids: readonly string[]) =>
        ADMIN_PAGES.map((page) => ({ ...page, moved: ids.includes(page.id) }));
      // `/admin/notices/:id` matches `/admin/notices/new`.
      expect(() => buildAdminUrlRules(live, moveOnly(["notice-detail"]))).toThrow(
        /notice-detail \(\/admin\/notices\/\[id\]\) would capture notice-new/,
      );
      expect(() => buildAdminUrlRules(live, moveOnly(["notice-new"]))).toThrow(
        /would capture notice-new/,
      );
      // Together, or with the list page above them, is fine.
      expect(() =>
        buildAdminUrlRules(live, moveOnly(["notices", "notice-detail", "notice-new"])),
      ).not.toThrow();
      expect(() => buildAdminUrlRules(live, moveOnly(["notices"]))).not.toThrow();
      // A synthetic pair the registry does not have, so the rule is not about notices.
      const pair = [
        { ...synthetic, id: "x-detail", oldPath: "/admin/synthetic/[id]", moved: true },
        {
          ...synthetic,
          id: "x-new",
          oldPath: "/admin/synthetic/new",
          hubPath: "/admin/synthetic-hub/synthetic/new",
          kind: "page" as const,
          moved: false,
        },
      ];
      expect(() => buildAdminUrlRules(live, pair, [])).toThrow(/x-detail .* would capture x-new/);
      expect(() =>
        buildAdminUrlRules(live, pair.map((page) => ({ ...page, moved: true })), []),
      ).not.toThrow();
    },
  );

  it("refuses a catch-all segment rather than guessing its pattern", () => {
    expect(() =>
      buildAdminUrlRules(true, [{ ...synthetic, oldPath: "/admin/synthetic/[...rest]" }], []),
    ).toThrow(/unsupported dynamic segment/);
  });

  it.each([false, true])(
    "resolves the whole registry, every page moved, with no loop or chain (live=%s)",
    async (live) => {
      const allMoved = ADMIN_PAGES.map((page) => ({ ...page, moved: true }));
      await expect(walkRegistry(allMoved, live)).resolves.toEqual([]);
    },
  );

  it.each(ADMIN_HUBS.map((hub) => hub.key))(
    "resolves the registry with only the %s hub moved, in both states",
    async (hubKey) => {
      const oneHubMoved = ADMIN_PAGES.map((page) => ({ ...page, moved: page.hub === hubKey }));
      await expect(walkRegistry(oneHubMoved, false)).resolves.toEqual([]);
      await expect(walkRegistry(oneHubMoved, true)).resolves.toEqual([]);
    },
  );
});

// ---------------------------------------------------------------------------
// Nothing outside the registry imports it but the files named below. Each one
// is a deliberate edit here, so a new reader is reviewed. In production the
// security map reads it (C2 #4799), and the parity census proves what that map
// answers did not change; since C3 (#4800) so do next.config.ts, the sidebar's
// active link and revalidateAdminPage, each unchanged until a page moves.
// ---------------------------------------------------------------------------

describe("the registry is inert", () => {
  const ROOT = process.cwd();
  const REGISTRY_DIR = "src/lib/admin-hubs/";
  /** Every file outside the registry that may import it, and why. */
  const IMPORTERS: Record<string, string> = {
    "e2e/admin-roles.spec.ts": "#5155: registry paths and page labels identify settled admin destinations",
    "src/app/(admin)/admin/membership/members/_hooks/use-members-query-state.test.tsx": "#5155: registry Members path defines the canonical URL for no-op replacement tests",
    "src/hooks/use-admin-list-url-sync.ts": "#5295: compares the address shown in served form (servedAdminPathname) before an admin list's router.replace",
    "src/hooks/__tests__/use-admin-list-url-sync.test.tsx": "#5295: registry Payments paths, old and hub, are the addresses the no-op replace tests open at",
    "src/app/(admin)/admin/finance/__tests__/list-address-sync.test.tsx": "#5295: registry Payments and Subscriptions paths are the addresses the no-op replace tests open at",
    "src/app/(admin)/admin/membership/membership-cancellations/__tests__/queue-pagination.test.tsx": "#5295: the registry Requests tab path is the address the no-op replace test opens at",
    "src/app/(admin)/admin/system/audit-log/__tests__/page-member-filter-url.test.tsx": "#5295: the registry Audit Log path is the address the no-op replace test opens at",
    "src/components/admin/booking-requests/__tests__/queue-pagination.test.tsx": "#5295: the registry Booking Requests path is the address each panel writes",
    "src/lib/__tests__/admin-member-applications-page.test.tsx": "#5295: the registry Member Applications path is the address the no-op replace test opens at",
    "src/lib/__tests__/admin-waitlist-refund-pages.test.tsx": "#5295: the registry Refund Requests path is the address the no-op replace test opens at",
    "src/app/(admin)/admin/booking-desk/bed-allocation/page.tsx":
      "#4972: the empty-lodge alert links to Lodges; C11 (#4808): and the Hut Leaders link is adminHref",
    "src/app/(admin)/admin/finance/xero/setup/xero-setup-wizard.tsx": "#4972: shares the step parameter and the webhooks and mapping step ids with the shortcuts",
    "src/lib/admin-permissions.ts":
      "C2: the route map's page half, the admission paths and the landing page are generated",
    "src/lib/admin-route-areas.ts":
      "ALP-653: the route map itself, moved out of admin-permissions.ts; its page half is generated",
    "src/config/feature-routes.ts":
      "C2: the admin page module gates are generated; C11 part 1 (#4808): the Display Setup exemption is its registry old path",
    "src/lib/__tests__/admin-hubs-registry.test.ts": "this suite",
    "src/lib/__tests__/admin-hub-route-parity.test.ts":
      "C2's census: each page's old and hub path answer as main's hand-written map did",
    "src/lib/__tests__/admin-hub-menu-palette.test.ts":
      "C13 (#4810): a sidebar row and a palette landing exist exactly when that root admits a sweep grid",
    "src/lib/__tests__/admin-route-area-matrix.test.ts":
      "the reviewed page -> area pin, one row per registered page",
    "src/lib/__tests__/admin-route-authorization-proof.test.ts":
      "sweeps every page at its old and hub path through the real guards",
    "src/lib/__tests__/admin-route-map-drift.test.ts":
      "enumerates pages from the registry, at both paths",
    "src/lib/__tests__/coverage-matrix-areas.test.ts":
      "takes COVERAGE_MATRIX.md's areas from the registry's old paths; #4813: pins each area's hub, screen and guide to its hub path",
    "next.config.ts": "C3: the redirects and beforeFiles rewrites are generated",
    "prisma/seed.ts":
      "C12 part 2 (#4809): the defaulted time-zone note names Club Time Zone's adminHref",
    "scripts/diagnose-calendar-access.ts":
      "C11 (#4808): the operator diagnostic prints the admin Calendar address as adminHref",
    "src/components/admin-sidebar.tsx":
      "C3: the active link is the registry's activeAdminHref; S2: the palette index is ADMIN_MENU_DESTINATIONS; " +
      "C7: the Help & system links and the Issue Reports badge are adminLink and adminHref; " +
      "C8: the Messages & email links are adminLink; " +
      "C9: the Members links and badges are adminLink and adminHref; " +
      "C10: the Bookings links and the Booking Requests badge are adminLink and adminHref; " +
      "C11 part 1 (#4808): the Lobby Display and Lodges links are adminLink; " +
      "C11 (#4808): and the other Lodge Operations links; C12 part 1 (#4809): the Setup link is adminLink; " +
      "C12 part 2 (#4809): and the other nine Club settings links",
    "src/lib/admin-work-queues.ts":
      "#4962: each officer work queue's link and label are adminLink and adminHref",
    "src/lib/__tests__/admin-work-queues.test.tsx":
      "#4962: pins the manual refund queue to the Payments page's adminHref",
    "src/lib/__tests__/admin-work-queue-census.test.ts":
      "#4962: resolves the dashboard's adminHref links to find a stray queue link",
    "src/lib/__tests__/hub-landing-routes.test.ts":
      "C13 (#4810): each landing directory is that hub's prefix",
    "src/lib/admin-hub-menu.ts":
      "C13 (#4810): the hub menu, the palette's landings and each landing page filter ADMIN_MENU_DESTINATIONS",
    "src/components/admin/hub-landing.tsx":
      "C13 (#4810): a hub landing lists the pages of that hub this officer can already open",
    "src/lib/admin-page-revalidation.ts": "C3: revalidateAdminPage revalidates a page's file path",
    "src/components/help-widget/help-widget-admin.tsx":
      "C3: admin help reads the pathname through canonicalAdminPathname",
    "src/components/nav-bar.tsx": "C3: the profile return-to uses servedAdminPathname",
    "src/app/(admin)/admin/finance/xero/page.tsx":
      "C3: currentXeroPath uses servedAdminPathname; C5: the setup link is adminHref",
    "src/app/(admin)/admin/finance/xero/_components/operations-panel.tsx":
      "C3: router.replace targets use servedAdminPathname",
    "src/app/(admin)/admin/finance/xero/_components/inbound-events-panel.tsx":
      "C3: router.replace targets use servedAdminPathname",
    "src/lib/__tests__/admin-hubs-active-link.test.ts": "C3: activeAdminHref and its census",
    "src/lib/admin-menu-path.ts":
      "C18 (#4815): a written menu path (Admin → hub → page) is built from ADMIN_HUBS and getAdminPage",
    "src/lib/__tests__/admin-menu-path.test.ts":
      "C18 (#4815): composes the expected menu paths and the hub labels from the registry",
    "src/lib/__tests__/google-oauth-auth.test.ts":
      "C18 (#4815): the verify return path is Google Sign-in Setup's adminHref",
    "src/app/(admin)/admin/finance/xero/_components/__tests__/contact-sync-panel-hosting-retry.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/finance/xero/_components/__tests__/erased-member-contacts-panel.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/finance/xero/_components/__tests__/health-diagnostics-partial-unlink.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/finance/xero/_components/__tests__/webhook-amber-badge.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/lodge-ops/display/setup/__tests__/display-wizard-steps.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/lodge-ops/display/templates/restore-built-ins.tsx":
      "C18 (#4815): names the Lobby Display address as adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/_components/other-lodges-panel.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/membership/deletion-requests/__tests__/deletion-requests-client.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/membership/members/[id]/_components/__tests__/member-credit-card-grant-account.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/membership/members/[id]/_components/__tests__/member-family-tree-card.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/membership/members/_components/__tests__/access-role-ui.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/membership/membership-types/__tests__/membership-types-page.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/settings/alpine-server/setup/server-connect-step.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(admin)/admin/settings/privacy-retention/__tests__/privacy-retention-client.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(public)/login/__tests__/login-page-session-redirect.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/(public)/login/__tests__/two-factor-detour-landing.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/app/api/admin/integrations/analytics/__tests__/route.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/__tests__/admin-command-palette.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/__tests__/admin-sidebar-club-time.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/__tests__/edit-booking-panel-finished-stay-promo.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/__tests__/member-guest-settings-card.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/admin/__tests__/admin-booking-tools-card.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/admin/__tests__/booking-withheld-emails-banner.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/admin/__tests__/dead-card-refunds-panel.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/admin/__tests__/environment-xero-containment.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/admin/booking-requests/__tests__/booking-approvals-error-attention.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/components/admin/booking-requests/__tests__/booking-change-requests-panel-finished-stay.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-api.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-booking-calendar.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-bookings-page.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-dashboard-deeplinks.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-dashboard-officer-cards.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-drilldown-back-links-client.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-hub-menu.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-members-xero-recovery.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-merged-page-tabs.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/admin-sidebar.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/audit-query.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/audit-timeline.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/bed-allocation-board-lodge-scope.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/booking-bed-allocation-panel.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/booking-calendar-lodge-not-set-up.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/booking-filters.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/booking-provider-mismatches.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/booking-requests-status-key-links.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/club-identity-e3-ui.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/config-self-heal.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/cron-credit-reconciliation.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/issue-reports-api.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/member-merge-page-attention.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/membership-cancellation-blocker-notice.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/post-login-landing.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/public-booking-requests-panel-data-attention.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/setup-page-permission-cards.test.tsx":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/setup-readiness.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/unpaid-finished-stays.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/xero-hardening.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/xero-oauth-routes.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/xero-operation-routes.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/xero-record-activity.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/email/__tests__/admin-alerts-membership.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/email/__tests__/admin-booking-request-quote-accepted-alert.test.ts":
      "C18 (#4815): pins the address the code links at to adminHref, now the hub URL",
    "src/lib/__tests__/feature-navigation.test.ts":
      "C4: a nav href's page file is the hub path once the Website pages have moved",
    "src/components/__tests__/admin-sidebar-active-link.test.tsx":
      "C3: the real sidebar over a moved Finance hub",
    "src/lib/__tests__/admin-page-revalidation.test.ts":
      "C3: revalidateAdminPage's targets and the revalidatePath census",
    "src/components/admin/admin-page-tabs.tsx":
      "S1: the tab shell reads and links a page's tabs through the registry",
    "src/components/admin/membership-cancellation-settings-tab.tsx":
      "S1: the Settings tab links Email Messages with adminHref",
    "src/app/(admin)/admin/rules/bookings-setup/page.tsx": "S1: its cards link with adminHref",
    "src/app/(admin)/admin/system/health/_components/integration-readiness-section.tsx":
      "S1: its cards link with adminHref; its id is the registry's anchor",
    "src/app/(admin)/admin/settings/setup/setup-page-client.tsx":
      "S1: the cards for the merged setup pages link with adminHref; C8: and the Notifications & Email card; " +
      "#4968: its heading is the registry label",
    "src/app/(admin)/admin/messages/notifications/page.tsx":
      "S1: the cancellation settings card links the Settings tab; C8: its other cards link with adminHref; " +
      "#4878: the Delivery Rules and Recipients titles are the registry labels",
    "src/components/admin/membership-cancellation-blocker-notice.tsx":
      "S1: the settings link is the queue's Settings tab",
    "src/lib/setup-readiness.ts":
      "S1: the cancellation step links the Settings tab; C5: Xero setup; " +
      "C6: the booking policies, age tier and seasons steps; C7: the System Health steps; " +
      "C9: the members step; C12 part 1 (#4809): the Club Config and Stripe steps, and the prose naming Setup; " +
      "C12 part 2 (#4809): the Club Time Zone, Environment Safety and Modules steps, and the prose naming " +
      "Club Time Zone and Club Currency & Locale",
    "src/lib/setup-readiness-xero-mapping.ts":
      "#5235: the mappings step, moved out of setup-readiness.ts; C5: Xero Setup's label; " +
      "#4972: the step opens Xero Setup at its mapping step",
    "src/lib/__tests__/admin-feature-search-index.test.ts":
      "S2: the palette census and its fail-closed property over every grid and seeded role",
    "src/lib/__tests__/contextual-help.test.ts":
      "#4878: the Member notices help title is the page's registry label",
    "src/lib/__tests__/display-builder-csp-static.test.ts":
      "C11 part 1 (#4808): reads the builder and preview addresses and treats their adminHref as a hard-navigation entry point",
    "src/app/(admin)/admin/messages/notifications/__tests__/hub-card-labels.test.tsx":
      "#4878: the Delivery Rules and Recipients cards show the registry labels",
    "src/lib/__tests__/admin-palette-lodge-scoped-pages.test.tsx":
      "S2: the lodge-scoped pages open from their palette href",
    "src/lib/__tests__/next-config-admin-hub-urls.test.ts":
      "S1: walks each retired page's redirect through the real config",
    "src/app/(admin)/layout.tsx": "C4: the site-style banner links with adminHref",
    "src/app/(admin)/admin/website/appearance/page.tsx": "C4: its title is the registry label",
    "src/lib/admin-appearance-pages.ts":
      "#108: the Website hub's cards and the Content sidebar menu, linked with adminHref",
    "src/lib/admin-nav-panels.ts":
      "#108: the role menus name their pages by registry id, matched in old-path form",
    "src/lib/admin-menu-role.ts":
      "C14: the role switcher decides which hubs to list from the registry's menu destinations",
    "src/app/api/admin/menu-role/route.ts":
      "C14: the save route 404s while ADMIN_HUBS_LIVE is off, before authentication",
    "src/lib/admin-preview-release.ts":
      "C15: Preview as role ships with the hubs; ADMIN_PREVIEW_LIVE re-reads the switch for every preview surface",
    "src/lib/__tests__/admin-menu-role.test.ts":
      "C14: the seeded menu table is the registry's hub labels",
    "src/lib/__tests__/admin-nav-panels.test.tsx":
      "#108: every page a role menu names is a sidebar page, at its adminHref",
    "src/app/(admin)/admin/website/appearance/identity/page.tsx":
      "C4: its back link is adminLink",
    "src/app/(admin)/admin/website/site-style/page.tsx":
      "C4: its back link is adminLink; C8: the Email Messages link is adminHref; C12 part 1 (#4809): and the Setup link",
    "src/app/(admin)/admin/website/site-content/page.tsx": "C4: its back link is adminLink",
    "src/app/(admin)/admin/website/site-banners/page.tsx": "C4: its back link is adminLink",
    "src/app/(admin)/admin/website/page-content/page.tsx": "C4: its back link is adminLink",
    "src/app/(admin)/admin/website/image-manager/page.tsx": "C4: its back link is adminLink",
    "src/app/(admin)/admin/website/mountain-conditions/page.tsx":
      "C4: its back link is adminLink",
    "src/app/(admin)/admin/settings/setup/foundations/page.tsx":
      "#4968: its title is the registry label and its back link adminLink; its cards moved to setup/hub-cards.ts",
    "src/app/(admin)/admin/rules/booking-policies/cancellation/page.tsx":
      "C4: the public-pages link is adminHref; C6: its back link is adminLink",
    "src/lib/analytics-privacy-policy.ts": "C4: the privacy-policy editor link is adminHref",
    "src/components/admin/analytics-integration-card.tsx":
      "C4: the privacy-policy fallback link is adminHref",
    "src/proxy.ts": "C4: a page reached only by another spelling of its path is a 404",
    "src/lib/contextual-help/admin/appearance-and-website.ts":
      "C4: the Website pages' help is keyed by each page's registry old path",
    "src/lib/__tests__/admin-page-exact-path-proxy.test.ts":
      "C4: the proxy's 404 for every registered page spelled another way",
    "src/app/(admin)/admin/booking-desk/book/page.tsx": "C5: the Xero setup link is adminHref",
    "src/app/(admin)/admin/booking-desk/book/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/booking-desk/booking-import/[id]/page.tsx":
      "#5005: its back link is adminLink",
    "src/components/admin/booking-import/booking-import-batches-card.tsx":
      "#5005: each batch links to its page with adminHref",
    "src/app/(admin)/admin/dashboard/page.tsx":
      "C5: the payments and refunds links, and the payments permission check, are adminHref; " +
      "C6: the seasons and promo-code links; C10: the Bookings, Booking Requests and Bed Allocation links; " +
      "C11 (#4808): the Hut Leaders and Roster links and permission checks",
    "src/app/(admin)/admin/finance/internet-banking/page.tsx": "C5: its back link is adminLink",
    "src/app/(admin)/admin/finance/xero/_components/health-diagnostics-panel.tsx":
      "C5: the member-grouping link is adminHref",
    "src/app/(admin)/admin/finance/xero/_components/contact-group-mismatch-panel.tsx":
      "#5234: the member-grouping and member links are adminHref",
    "src/app/(admin)/admin/finance/xero/_components/__tests__/health-diagnostics-review-by-hand.test.tsx":
      "#5234: it asserts the member links are adminHref",
    "src/app/(admin)/admin/finance/xero/_components/webhook-amber-badge.tsx":
      "C5: the webhook setup link is adminHref; #4972: it is built by the shared Xero Setup step helper",
    "src/app/(admin)/admin/finance/xero/_components/xero-setup-page-client.tsx":
      "C5: its back link is adminHref; C12 part 2 (#4809): it is adminLink to Integrations",
    "src/app/(admin)/admin/finance/xero/setup/xero-completion-steps.tsx":
      "C5: the Xero admin link is adminHref",
    "src/app/(admin)/admin/settings/integrations/page.tsx":
      "C5: the Xero setup card is adminHref; C7: and the backup setup and AI assistant cards; " +
      "C12 part 2 (#4809): the permission check on its own address is adminHref",
    "src/app/(admin)/admin/settings/modules/_components/module-card.tsx":
      "C5: the Xero module setup link is adminHref; #5243: moved here from the Modules page; " +
      "C12 part 1 (#4809): and the Google sign-in one; " +
      "C12 part 2 (#4809): and the analytics and Alpine Central Server ones, to Integrations",
    "src/app/(admin)/admin/settings/setup/finance/page.tsx":
      "#4968: its heading is the registry label and its back link adminLink; its cards moved to setup/hub-cards.ts",
    "src/app/(admin)/admin/settings/stripe/setup/page.tsx":
      "C5: the payments link is adminHref; C12 part 2 (#4809): its back link is adminLink to Integrations",
    "src/components/admin/booking-requests/booking-approvals-panel.tsx":
      "C5: the refunds link is adminHref; C10: the booking record and the changes tab",
    "src/components/admin/subscription-lockout-settings-panel.tsx":
      "C5: the Xero setup links are adminHref; C6: the fee console and age tier links",
    "src/lib/__tests__/asset-url-404.test.ts":
      "C5: the beforeFiles pin follows the moved Website and Finance pages; C12 part 1 (#4809): and Setup",
    "src/lib/admin-member-detail-helpers.ts":
      "C5: the member back-link label is the registry label of the Bookings or Finance page it returns to",
    "src/lib/audit-query.ts":
      "C5, C6: audit deep links use adminHref; C7: and the lifecycle audit link; C8: and the communications links; " +
      "C9: and the member, family group, cancellation and deletion links; C11 (#4808): and the Chores, Hut Leaders and kiosk links",
    "src/lib/booking-provider-mismatches.ts":
      "C5: the settlement-queue link is adminHref; C10: the Waitlist link",
    "src/lib/diagnostics/page-context/__tests__/registry.test.ts":
      "C5: a diagnostics row's file is the hub path once its page has moved",
    "src/lib/email-message-audit-defaults.ts":
      "C5: default email deep links use adminHref; C10: and the Bookings, Waitlist and Bed Allocation ones; " +
      "C12 part 1 (#4809): and the Central Server Version one",
    "src/lib/email-templates/admin-finance.ts": "C5: finance alert buttons use adminHref",
    "src/lib/email-templates/admin-ops.ts":
      "C5: the digest's finance links use adminHref; C10: and its Bookings links; " +
      "C12 part 1 (#4809): and its Alpine Central Server setup button",
    "src/lib/email-templates/admin-xero-reports.ts": "C5: the report buttons use adminHref",
    "src/lib/email/admin-alerts-booking-money-census.ts": "#4910: the Stuck States review link is adminHref",
    "src/lib/email/admin-alerts-finance.ts": "C5: payment review links use adminHref",
    "src/lib/email/admin-alerts-internet-banking-started-stay.ts":
      "C5: the payments review link is adminHref",
    "src/lib/email/admin-alerts-internet-banking.ts": "C5: the payments review link is adminHref",
    "src/lib/email/admin-alerts-late-capture.ts": "C5: the payments review links are adminHref",
    "src/lib/email/admin-alerts-settlement.ts": "C5: the payments review links are adminHref",
    "src/lib/finance-dashboard-page/sync-health-view.ts": "C5: the Xero admin link is adminHref",
    "src/lib/finance-sync-health.ts":
      "C5: the Xero admin link is adminHref; C12 part 1 (#4809): and the Finance Setup mappings link",
    "src/lib/stuck-state-dashboard.ts":
      "C5, C7: stuck-state links use adminHref; C7: the voided bank refund notes row is adminAnchorHref; " +
      "C9: the unreachable-members rows use adminHref; " +
      "C10: the Bookings, Waitlist, Bed Allocation and Booking Requests links; C11 (#4808): the Hut Leaders link",
    "src/lib/stuck-state-money-signals.ts":
      "#4910: the money check rows are adminAnchorHref, and their Background Jobs and member links adminHref",
    "src/lib/xero-record-activity.ts":
      "C5: the payments back link is adminLink; C9: the member back links and C10: the Bookings links are adminHref; " +
      "#4968: the cancellations back link reads the registry label",
    "src/lib/xero-record-links.ts": "C5: a Xero record's URL is adminHref",
    "src/lib/contextual-help/admin/finance.ts":
      "C5: the Finance pages' help is keyed by each page's registry old path; C6: and the fee console's",
    "src/lib/contextual-help/admin/members.ts":
      "C5: the Subscriptions help is keyed by its registry old path; C8: and Communications' and Member Notices'; " +
      "C9: and the Members pages'",
    "src/lib/contextual-help/questions-admin.ts":
      "C5: the Finance pages' question chips are keyed by each page's registry old path; C6: and Seasons'; " +
      "C7: and the Audit Log's; C8: and Communications'; C9: and the Members and Applications chips; " +
      "C10: and the Bookings pages'; C11 (#4808): and the Roster's; C12 part 1 (#4809): and Setup's; " +
      "C12 part 2 (#4809): and Modules'",
    "src/app/(admin)/admin/finance/payments/page.tsx": "C5: its own address is adminHref",
    "src/app/(admin)/admin/finance/refund-requests/page.tsx": "C5: its own address is adminHref",
    "src/app/(admin)/admin/finance/subscriptions/page.tsx": "C5: its own address is adminHref",
    "src/app/(admin)/admin/finance/xero/records/[localModel]/[localId]/page.tsx":
      "C5: the fallback back link is adminLink",
    "src/app/(admin)/admin/finance/xero/unallocated-payments/page.tsx": "#5204: a member row links the member at adminHref",
    "src/app/(admin)/admin/finance/xero/setup/xero-wizard-steps.tsx":
      "C5: the OAuth connect step returns to Xero Setup at its adminHref",
    "src/app/api/admin/xero/callback/route.ts":
      "C5: the OAuth callback's default landing is Xero Sync at its adminHref",
    "src/app/api/admin/email-bounce-mailbox/sign-in/callback/route.ts":
      "#5518: the bounce mailbox sign-in's callback returns to Email Deliverability at its adminHref",
    "src/lib/cron-credit-reconciliation.ts": "C5: the refund credit-note alert links Xero Sync at its adminHref",
    "src/lib/__tests__/admin-member-detail-helpers.test.ts":
      "C5: the member back-link labels are the registry's",
    "src/lib/__tests__/admin-moved-page-literals.test.ts":
      "C5: no production code spells a moved page's old URL as a literal",
    "src/lib/__tests__/admin-hub-card-titles.test.ts":
      "a hub card that opens a whole page is titled with its registry label",
    "src/lib/__tests__/xero-oauth-return-path.test.ts":
      "C5: the OAuth return-path check accepts both Xero landing pages at either place",
    "src/lib/__tests__/xero-setup-links.test.ts":
      "#4972: the Xero Setup step shortcuts open the mapping and webhooks steps",
    "src/app/(admin)/admin/rules/booking-policies/page.tsx": "C6: its cards link with adminHref; #4968: three card titles read the registry label",
    "src/app/(admin)/admin/rules/booking-policies/adult-member-hosting/page.tsx":
      "C6: its back link is adminLink",
    "src/app/(admin)/admin/rules/booking-policies/group-discount/page.tsx":
      "C6: its back link is adminLink",
    "src/app/(admin)/admin/rules/booking-policies/minimum-stay/page.tsx":
      "C6: its back link is adminLink",
    "src/app/(admin)/admin/rules/booking-policies/periods/page.tsx": "C6: its back link is adminLink",
    "src/app/(admin)/admin/rules/booking-policies/public-requests/page.tsx":
      "C6: its back link is adminLink",
    "src/lib/__tests__/fee-configuration-redirect.test.ts":
      "C18 (#4815): both retired Fee Configuration addresses, one hop through the real config",
    "src/app/(admin)/admin/rules/fees/_components/finance-fees-sections.tsx":
      "#4496: the Subscription Categories links are adminHref",
    "src/app/(admin)/admin/rules/fees/_components/hut-fees-section.tsx": "C6: the Seasons link is adminHref",
    "src/app/(admin)/admin/rules/seasons/page.tsx": "C6: the Fees link is adminHref",
    "src/app/(admin)/admin/finance/xero/_components/mappings-panel.tsx":
      "C6: the fee console link is adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/[id]/page.tsx":
      "C6: the Seasons & Rates card's link, and the fees and seasons permission checks, are adminHref; " +
      "C11 part 1 (#4808): its back links and the setup, display, roster and central lodge links are adminHref; " +
      "C11 (#4808): the Rooms & Beds, Lockers and Chores cards and the Lockers permission check",
    "src/app/(admin)/admin/lodge-ops/lodges/[id]/setup/page.tsx":
      "C6: the seasons link is adminHref; C11 part 1 (#4808): its back links and lodge links are adminHref; " +
      "C11 (#4808): the Rooms & Beds and Chores links",
    "src/app/(admin)/admin/lodge-ops/lodges/_components/other-lodge-season-rates.tsx": "C6: the Fees link is adminHref",
    "src/app/(admin)/admin/membership/membership-types/page.tsx": "C6: the age tier settings link is adminHref",
    "src/app/(admin)/admin/lodge-ops/rooms-beds/page.tsx": "C6: its back link is adminLink",
    "src/lib/contextual-help/admin/rates-and-policies.ts":
      "C6: the Rules pages' help is keyed by each page's registry old path",
    "src/lib/contextual-help/admin/setup-and-configuration.ts":
      "C6: the Bookings Setup help is keyed by its registry old path; " +
      "C8: and Notifications & Email's and Booking Messages'; " +
      "C9: and the Members setup pages'; C11 (#4808): and Rooms & Beds'; " +
      "C12 part 1 (#4809): and the three setup pages'; " +
      "C12 part 2 (#4809): and Integrations', Modules', Club Time Zone's, Club Currency & Locale's and Access Roles'",
    "src/app/(admin)/admin/system/audit-log/page.tsx": "C7: its own address is adminHref",
    "src/app/(admin)/admin/system/background-jobs/page.tsx": "C7: its back link is adminLink",
    "src/app/(admin)/admin/system/email-deliverability/email-deliverability-client.tsx": "C7: its back link is adminLink",
    "src/app/(admin)/admin/system/backups/backups-client.tsx": "C7: the backup setup link is adminHref",
    "src/app/(admin)/admin/system/backups/setup/backup-wizard-steps.tsx":
      "C7: the Database Backups link is adminHref",
    "src/app/(admin)/admin/system/health/_components/email-deliverability-section.tsx":
      "#4963: an exhausted failure's member link is adminHref, from the stored member id only",
    "src/app/(admin)/admin/system/health/_components/health-dashboard.tsx":
      "C7: the Email Deliverability and Background Jobs cards link with adminHref",
    "src/app/(admin)/admin/system/stuck-states/page.tsx": "C7: the System Health link is adminHref",
    "src/app/(admin)/admin/booking-desk/waitlist/page.tsx":
      "C7: the audit-log and email deliverability links are adminHref; C10: its own address is adminHref",
    "src/app/api/issue-reports/route.ts": "C7: the alert email's Issue Reports link is adminHref",
    "src/components/admin/admin-booking-tools-card.tsx":
      "C7: the audit log link is adminHref; C10: the Bed Allocation return-to",
    "src/components/admin/booking-withheld-emails-banner.tsx":
      "C7: the email deliverability link is adminHref",
    "src/lib/contextual-help/admin/monitoring-and-support.ts":
      "C7: the Help & system pages' help is keyed by each page's registry old path; " +
      "C9: and Deletion Requests'",
    "src/lib/route-error-probe.ts": "C7: the probe's path is adminHref",
    "src/components/admin/bank-refund-voids-to-answer-panel.tsx":
      "C7: its card's id is the Stuck States page's registry anchor; C10: the booking record links",
    "src/lib/__tests__/stuck-state-dashboard.test.ts":
      "C7: the voided bank refund notes row links the registry anchor",
    "src/lib/setup-readiness-data-keys.ts": "C7: the data-key check links System Health with adminHref",
    "src/lib/setup-readiness-email.ts": "C7: the Email Delivery check links System Health with adminHref",
    "src/lib/setup-readiness-database-role.ts":
      "#4904: the database-role check links System Health with adminHref",
    "src/app/(admin)/admin/messages/notification-rules/page.tsx": "C8: its back link is adminLink",
    "src/app/(admin)/admin/messages/notification-recipients/page.tsx": "C8: its back link is adminLink",
    "src/app/(admin)/admin/messages/email-messages/page.tsx": "C8: its back link is adminLink",
    "src/app/(admin)/admin/messages/booking-messages/page.tsx": "C8: its back link is adminLink",
    "src/app/(admin)/admin/messages/notices/page.tsx":
      "C8: the notice and new-notice links are adminHref",
    "src/app/(admin)/admin/messages/notices/[id]/page.tsx": "C8: its back link is adminLink",
    "src/app/(admin)/admin/messages/notices/new/page.tsx": "C8: its back link is adminLink",
    "src/components/admin/notice-editor.tsx":
      "C8: saving and cancelling return to Member Notices at its adminHref",
    "src/components/admin/club-posts/club-posts-admin.tsx":
      "C8: the Message Board's tab links and search form address it at its adminHref",
    "src/app/(admin)/admin/membership/subscription-categories/page.tsx":
      "#4496: added after C8, registered in MEMBERS_HUB; its Fees link is adminHref; #4968: its heading is the registry label",
    "src/app/(admin)/admin/finance/xero/_components/contact-sync-panel.tsx":
      "C9: the affected-member link is adminHref",
    "src/app/(admin)/admin/finance/xero/_components/erased-member-contacts-panel.tsx":
      "C9: the member link is adminHref",
    "src/app/(admin)/admin/finance/xero/_components/missing-contacts-panel.tsx":
      "C9: the member link is adminHref",
    "src/app/(admin)/admin/finance/xero/_components/shared.tsx": "C9: the sync-report member links are adminHref",
    "src/app/(admin)/admin/finance/xero/_components/tax-category-mapping-card.tsx":
      "#5209: the read-only income row links to the GST / tax treatment card by adminHref",
    "src/app/(admin)/admin/membership/deletion-requests/deletion-requests-client.tsx":
      "C9: the return-to is adminHref",
    "src/app/(admin)/admin/membership/family-groups/page.tsx":
      "C9: router.replace of its own address uses adminHref",
    "src/app/(admin)/admin/membership/induction/page.tsx":
      "C9: the settings link is adminHref; #4968: its heading is the registry label",
    "src/app/(admin)/admin/membership/induction/settings/page.tsx":
      "C9: the back link is adminHref; #4968: it is adminLink, so its words are the registry label",
    "src/app/(admin)/admin/membership/member-applications/page.tsx":
      "C9: router.replace of its own address (filter and page) uses adminHref; #4968: its heading is the registry label",
    "src/app/(admin)/admin/membership/member-fields/page.tsx": "C9: its back link is adminLink",
    "src/app/(admin)/admin/membership/members/[id]/_components/member-dependents-card.tsx":
      "C9: the dependent link is adminHref",
    "src/app/(admin)/admin/membership/members/[id]/_components/member-family-tree-card.tsx":
      "C9: the relative link is adminHref",
    "src/app/(admin)/admin/membership/members/[id]/_components/member-lifecycle-card.tsx":
      "C9: the cancellation queue link is adminHref",
    "src/app/(admin)/admin/membership/members/[id]/_components/member-page-unavailable.tsx":
      "#5216: the page's h1 while loading, not found or failed is the registry label",
    "src/app/(admin)/admin/membership/members/[id]/_components/member-parent-links-card.tsx":
      "C9: the parent link is adminHref",
    "src/app/(admin)/admin/membership/members/[id]/_components/member-partner-link-card.tsx":
      "C9: the partner link is adminHref",
    "src/app/(admin)/admin/membership/members/[id]/_components/pending-credit-corrections.tsx":
      "C9 (#5241): the Xero operations link is adminHref",
    "src/app/(admin)/admin/membership/members/[id]/merge/page.tsx": "C9: its links are adminHref and adminLink",
    "src/app/(admin)/admin/membership/members/[id]/page.tsx": "C9: its links are adminHref",
    "src/app/(admin)/admin/membership/members/_components/member-table.tsx": "C9: the member links are adminHref",
    "src/app/(admin)/admin/membership/members/_hooks/use-members-query-state.ts":
      "C9: router.replace of the members list uses adminHref",
    "src/app/(admin)/admin/membership/members/page.tsx": "C9: its own address is adminHref",
    "src/app/(admin)/admin/membership/membership-cancellations/page.tsx":
      "C9: its own address and the member links are adminHref; #4968: its heading is the registry label",
    "src/app/(admin)/admin/membership/membership-setup/page.tsx": "C9: its cards are adminLink",
    "src/app/(admin)/admin/membership/subscription-lockout/page.tsx":
      "C9: its back link is adminLink; #4968: its heading is the registry label",
    "src/app/(admin)/admin/settings/privacy-retention/privacy-retention-client.tsx": "C9: the member link is adminHref",
    "src/app/(admin)/admin/rules/promo-codes/promo-redemptions-panel.tsx": "C9: the member link is adminHref",
    "src/components/admin/booking-requests/booking-change-request-finished-stay.tsx":
      "C9: the member link is adminHref",
    "src/components/admin/environment-xero-containment.tsx": "C9: the member link is adminHref",
    "src/components/admin/induction-register-table.tsx": "C9: the print link is adminHref",
    "src/components/audit-timeline.tsx": "C9: the member link is adminHref",
    "src/components/calendar/event-details-view.tsx": "C9: the work-party admin link is adminHref",
    "src/components/calendar/__tests__/event-dialog-work-party-link.test.tsx":
      "C9: pins the work-party admin link to adminHref",
    "src/lib/email-templates/admin-membership.ts": "C9: the family-groups button is adminHref",
    "src/lib/email/admin-alerts-membership.ts": "C9: the review URLs are adminHref",
    "src/lib/xero-admin-health.ts": "C9: the unlinked-members link is adminHref",
    "src/app/(admin)/admin/booking-desk/bookings/page.tsx":
      "C10: its own address and its links are adminHref; C9: the member link is adminHref; " +
      "#4968: its heading is the registry label",
    "src/app/(admin)/admin/booking-desk/booking-requests/page.tsx": "C10: its own address is adminHref",
    "src/app/(authenticated)/book/_hooks/use-booking-wizard.ts":
      "C10: finishing the wizard opens Book on Behalf at its adminHref",
    "src/app/(authenticated)/bookings/[id]/page.tsx":
      "C10: an officer's back link is the Bookings page at its adminHref",
    "src/components/admin-booking-calendar.tsx": "C10: its address is adminHref",
    "src/components/admin/booking-bed-allocation-panel.tsx":
      "C10: the board link is adminHref; C11 (#4808): and the Hut Leaders link",
    "src/components/admin/hut-leader-handovers-card.tsx": "C11 (#4808): the Hut Leaders link is adminHref",
    "src/lib/maintenance-report-alert.ts": "C11 (#4808): the alert email's report link is Lodge Maintenance's adminHref",
    "src/components/admin/booking-filters.tsx": "C10: its address is adminHref",
    "src/components/admin/booking-requests/booking-change-requests-panel.tsx":
      "C10: its address and the approvals tab are adminHref; C9: the member link is adminHref",
    "src/components/admin/booking-requests/policy-exception-requests-panel.tsx":
      "C10: its address is adminHref; C9: the member link is adminHref",
    "src/components/admin/booking-requests/public-booking-requests-panel.tsx":
      "C10: its address is adminHref",
    "src/components/admin/card-refunds-paid-twice-list.tsx": "C10: the booking record links are adminHref",
    "src/components/admin/dead-card-refunds-panel.tsx": "C10: the booking record links are adminHref",
    "src/lib/admin-booking-requests-path.ts":
      "C10: Booking Requests links start from adminHref; C18 (#4815): its tabs are the registry's",
    "src/lib/contextual-help/admin/bookings-and-beds.ts":
      "C10: the Bookings pages' help is keyed by each page's registry old path",
    "src/lib/email-templates/admin-booking.ts": "C10: booking alert buttons use adminHref",
    "src/lib/email/admin-alerts-booking.ts": "C10: booking review links use adminHref",
    "src/lib/unpaid-finished-stays-hrefs.ts": "C10: the unpaid-stays links are adminHref",
    "src/lib/email/admin-alerts-email-complaint.ts":
      "#5469: the complaint alert's Email Deliverability link is adminHref",
    "src/lib/email-message-complaint-alert.ts":
      "#5469: the complaint alert's preview sample of that link is adminHref",
    "src/lib/__tests__/booking-requests-stub-redirect.test.ts":
      "C18 (#4815): both retired addresses of each Bookings tab, one hop through the real config; buildBookingRequestsHref in both switch states",
    "src/lib/__tests__/admin-page-headings.test.ts":
      "#4968: every page heading is its registry label",
    "src/lib/__tests__/admin-leaf-back-links.test.tsx": "#4968: the induction back link reads the registry label",
    "src/lib/__tests__/admin-setup-hubs.test.tsx":
      "#4968: no setup card links to the page it is shown on",
    "src/lib/__tests__/setup-page-view-only.test.tsx":
      "#4968: the Setup heading assertion reads the registry label",
    "src/app/(admin)/admin/settings/setup/hub-cards.ts":
      "#4968: the setup cards, titled with registry labels and linked with adminHref; C9: the Membership & Members card is adminHref; #4972: the Xero Mappings card opens Xero Setup at its mapping step",
    "src/app/(admin)/admin/settings/alpine-server/setup/page.tsx":
      "#4968: its heading is the registry label; C12 part 2 (#4809): its back link is adminLink to Integrations",
    "src/app/(admin)/admin/lodge-ops/chores/page.tsx": "#4968: its heading is the registry label",
    "src/app/(admin)/admin/settings/config-transfer/page.tsx": "#4968: its heading is the registry label",
    "src/app/(admin)/admin/settings/config-transfer/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/settings/integrations/__tests__/heading-outline.test.tsx":
      "#5216: the level-2 card titles the outline test expects are the setup pages' registry labels",
    "src/app/(admin)/admin/membership/subscription-categories/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/settings/modules/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/settings/alpine-server/setup/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/settings/setup/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/settings/setup/finance/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/settings/video-meetings/setup/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/settings/modules/page.tsx":
      "#5216: its h1, visible or hidden while the modules load, is the registry label",
    "src/app/(admin)/admin/lodge-ops/roster/page.tsx":
      "#4968: its heading is the registry label; C11 (#4808): the print link is adminHref",
    "src/app/(admin)/admin/lodge-ops/roster/[date]/print/page.tsx": "C11 (#4808): its back link is adminHref",
    "src/app/(admin)/admin/rules/age-tier-settings/page.tsx": "#4968: its heading is the registry label",
    "src/app/(admin)/admin/rules/age-tier-settings/__tests__/heading-outline.test.tsx":
      "#5216: the h1 the outline test expects is the page's registry label",
    "src/app/(admin)/admin/system/backups/setup/page.tsx":
      "#4968: its heading is the registry label; C12 part 2 (#4809): its back link is adminLink to Integrations",
    "src/app/(admin)/admin/settings/video-meetings/setup/page.tsx":
      "#4968: its heading is the registry label; C12 part 2 (#4809): its back link is adminLink to Integrations",
    "src/app/(admin)/admin/system/backups/setup/backup-setup-wizard.tsx":
      "#4968: the wizard card is titled with the page's registry label, as its page heading is",
    "src/components/admin/booking-policies/booking-periods-section.tsx":
      "#4968: the card title is the Booking Periods registry label, as the page heading is",
    "src/components/admin/booking-policies/minimum-night-stay-section.tsx":
      "#4968: the card title is the Minimum Stay registry label, as the page heading is",
    "src/components/admin/booking-policies/__tests__/list-editor-focus-return.test.tsx":
      "#4968: finds the Booking Periods card by its registry label",
    "src/components/admin/booking-policies/__tests__/list-scope-switch.test.tsx":
      "#4968: checks the Booking Periods and Minimum Stay card titles by their registry labels",
    "src/components/admin/booking-policies/__tests__/row-action-focus-return.test.tsx":
      "#4968: finds the Booking Periods and Minimum Stay cards by their registry labels",
    "e2e/admin-retroactive-booking.spec.ts":
      "#4968: waits for the Book on Behalf heading by its registry label",
    "e2e/book-on-behalf-nonmember.spec.ts":
      "#4968: waits for the Book on Behalf heading by its registry label",
    "e2e/booking-import.spec.ts":
      "#5005: opens Import Paid Bookings at its registry path",
    "e2e/dual-hat-booking.spec.ts":
      "#4968: waits for the Book on Behalf heading by its registry label",
    "e2e/config-transfer.spec.ts":
      "#4968: waits for the Export & Import heading by its registry label",
    "e2e/helpers/admin-url.ts":
      "C17: the browser suite's one source of admin URLs re-exports adminHref and adminTabHref",
    "e2e/admin-hubs.spec.ts":
      "C17: the on-state hub specs are generated from ADMIN_PAGES, ADMIN_RETIRED_PAGES and ADMIN_HUBS_LIVE",
    "e2e/admin-hubs-off-state.spec.ts":
      "C17: the off-state smoke spec picks one moved page per hub from ADMIN_HUBS and skips on ADMIN_HUBS_LIVE",
    "src/lib/__tests__/admin-url-census.test.ts":
      "C17: pins adminUrlPattern against the registry in both switch states",
    "src/app/(admin)/admin/settings/alpine-server/setup/alpine-server-setup.tsx": "C11 part 1 (#4808): the Lodges link is adminHref",
    "src/app/(admin)/admin/lodge-ops/display/page.tsx":
      "C11 part 1 (#4808): the hub's cards are adminHref, titled with their pages' registry labels",
    "src/app/(admin)/admin/lodge-ops/display/builder/page.tsx":
      "#4968: its heading is the registry label; C11 part 1 (#4808): its back link is adminLink, the Advanced mode links adminHref",
    "src/app/(admin)/admin/lodge-ops/display/devices/page.tsx": "C11 part 1 (#4808): its back link is adminLink",
    "src/app/(admin)/admin/lodge-ops/display/layouts/page.tsx":
      "#4968: its heading is the registry label; C11 part 1 (#4808): its back link is adminLink, the builder's hard link adminHref",
    "src/app/(admin)/admin/lodge-ops/display/preview/page.tsx": "C11 part 1 (#4808): its back link is adminLink",
    "src/app/(admin)/admin/lodge-ops/display/reference/page.tsx":
      "#4968: its heading is the registry label; C11 part 1 (#4808): its back link is adminLink",
    "src/app/(admin)/admin/lodge-ops/display/setup/display-wizard-state.ts":
      "C11 part 1 (#4808): DISPLAY_WIZARD_HREF is Display Setup's adminHref",
    "src/app/(admin)/admin/lodge-ops/display/setup/display-wizard-steps.tsx":
      "C11 part 1 (#4808): the builder, preview, Devices and lodge display links are adminHref",
    "src/app/(admin)/admin/lodge-ops/display/setup/page.tsx":
      "#4968: its heading is the registry label; C11 part 1 (#4808): its back link is adminLink",
    "src/app/(admin)/admin/lodge-ops/display/setup/display-setup-wizard.tsx":
      "#4968: the wizard card is titled with the page's registry label, as its page heading is",
    "src/app/(admin)/admin/lodge-ops/display/templates/page.tsx":
      "C11 part 1 (#4808): its back link is adminLink, the preview and builder window.open targets adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/page.tsx": "C11 part 1 (#4808): a new lodge opens its setup at adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/[id]/central-lodge/page.tsx": "C11 part 1 (#4808): its back link is adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/[id]/display/page.tsx": "C11 part 1 (#4808): its back link is adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/[id]/roster/page.tsx": "C11 part 1 (#4808): its back link is adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/_components/lodge-properties-card.tsx":
      "C11 part 1 (#4808): each lodge's Configure link is adminHref",
    "src/components/admin/lodge-capacity-settings-link.ts":
      "C11 part 1 (#4808): the capacity field link starts from the lodge page's adminHref",
    "src/lib/contextual-help/admin/lodge-operations.ts":
      "C11 (#4808): the Lodge pages' help is keyed by each page's registry old path",
    "src/lib/__tests__/admin-display-settings-redirect.test.ts":
      "C18 (#4815): both retired Display Settings addresses, one hop through the real config",
    "src/lib/csp.ts":
      "C11 part 1 (#4808): the preview and builder CSP allowlists hold each page's old path and hub path",
    "src/lib/auth.ts":
      "C12 part 1 (#4809): the Google verify callback returns to Google Sign-in Setup's adminHref, a relative same-origin path",
    "src/app/(admin)/admin/settings/google/setup/google-wizard-steps.tsx":
      "C12 part 1 (#4809): the verify round-trip's callbackUrl is Google Sign-in Setup's adminHref; " +
      "C12 part 2 (#4809): the Login & Security link is adminHref",
    "src/components/admin/google-security-card.tsx":
      "C12 part 1 (#4809): the Google sign-in setup links are adminHref",
    "src/app/(admin)/admin/lodge-ops/lodges/_components/other-lodges-panel.tsx":
      "C12 part 1 (#4809): the Alpine Central Server setup link is adminHref",
      "src/app/(admin)/admin/settings/google/setup/page.tsx":
      "C12 part 2 (#4809): its back link is adminLink to Integrations",
    "src/app/(admin)/admin/system/ai-assistant/page.tsx":
      "C12 part 2 (#4809): its back link is adminLink to Integrations",
    "src/app/(admin)/admin/system/backups/page.tsx":
      "C12 part 2 (#4809): its back link is adminLink to Integrations",
    "src/app/(admin)/admin/settings/privacy-retention/page.tsx":
      "C12 part 2 (#4809): the layout guard's fallback, its own address, is adminHref",
    "src/app/(admin)/admin/system/ai-diagnostics/_components/diagnostics-budget-card.tsx":
      "C12 part 2 (#4809): the Modules link is adminHref",
    "src/components/admin/maintenance/maintenance-settings-section.tsx":
      "C12 part 2 (#4809): the Modules link is adminHref",
    "src/components/admin/member-guest-settings-card.tsx":
      "C12 part 2 (#4809): the Modules link is adminHref",
    "src/components/help-widget/diagnostics-view.tsx":
      "C12 part 2 (#4809): the Modules link is adminHref",
    "src/components/admin/card-payments-refused-banner.tsx":
      "C12 part 2 (#4809): the Club Currency & Locale link is adminHref",
    "src/lib/setup-readiness-environment-role.ts":
      "C12 part 2 (#4809): the step's prose names Environment Safety's adminHref",
    "src/lib/config-self-heal-club-format.ts":
      "C12 part 2 (#4809): the repair notes name Club Currency & Locale's adminHref",
    "src/lib/config-self-heal-steps.ts":
      "C12 part 2 (#4809): the repair note names Club Time Zone's adminHref",
    "src/lib/diagnostics/tools/packs/booking-evidence.ts":
      "C12 part 2 (#4809): the no-time-zone error names Club Time Zone's adminHref",
    "src/instrumentation.node.ts":
      "C12 part 2 (#4809): the boot log lines name Environment Safety's adminHref, loaded with the logger " +
      "inside the non-production branch",
};
  const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
  const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'][^"']*admin-hubs(?:\/[^"']*)?["']/m;

  function sourceFiles(dir: string): string[] {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs, { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : sourceFiles(rel);
      }
      return SOURCE.test(entry.name) ? [rel] : [];
    });
  }

  it("is imported by no file outside src/lib/admin-hubs/ but the reviewed importers", () => {
    const rootConfigs = fs
      .readdirSync(ROOT)
      .filter((name) => SOURCE.test(name));
    const files = [
      ...rootConfigs,
      ...["src", "scripts", "e2e", "prisma"].flatMap(sourceFiles),
    ];
    expect(files.length).toBeGreaterThan(1000);

    const importers = files.filter(
      (file) =>
        !file.startsWith(REGISTRY_DIR) &&
        IMPORT.test(fs.readFileSync(path.join(ROOT, file), "utf8")),
    );
    // Both directions: an unreviewed importer fails, and so does a stale entry.
    expect(importers.sort()).toEqual(Object.keys(IMPORTERS).sort());
  }, CENSUS_TIMEOUT_MS);

  it("uses only relative imports inside the registry, so next.config.ts can load it", () => {
    const aliased = sourceFiles(REGISTRY_DIR.slice(0, -1)).filter((file) =>
      /from\s*["']@\//.test(fs.readFileSync(path.join(ROOT, file), "utf8")),
    );
    expect(aliased).toEqual([]);
  });
});
