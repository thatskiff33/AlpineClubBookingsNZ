import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { getVisibleAdminNavSections } from "@/components/admin-sidebar";
import { requireCalendarDate } from "@/lib/club-time";
import {
  ADMIN_PAGES,
  activeAdminHref,
  canonicalAdminPathname,
  servedAdminPathname,
} from "@/lib/admin-hubs";
import { getContextualHelp } from "@/lib/contextual-help";
import type { AdminHubPage } from "@/lib/admin-hubs/define";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

// The legacy sidebar is the menu only while the switch is off, which since C18
// (#4815) is the rollback state; this file pins its active link in that state,
// so the switch reads false here. The on-state case is "over a moved registry".
vi.mock("@/lib/admin-hubs/release", () => ({ ADMIN_HUBS_LIVE: false }));

// ---------------------------------------------------------------------------
// The registry's `samePage()` for the sidebar (epic #4468, C3 #4800):
// `activeAdminHref` reads a moved page's old path and hub path as one page.
// `src/components/__tests__/admin-sidebar-active-link.test.tsx` renders the
// real sidebar over a moved hub; this file holds the function's own cases and
// the census that keeps the sidebar on it.
// ---------------------------------------------------------------------------

/** The sidebar's rule before C3, verbatim: the deepest href the pathname is at or under. */
function legacyActiveHref(pathname: string, hrefs: readonly string[]): string {
  return hrefs
    .filter((href) => pathname === href || pathname.startsWith(`${href}/`))
    .reduce((best, href) => (href.length > best.length ? href : best), "");
}

const allOn = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;

/** Every href the sidebar can render, the dated queue links included. */
const SIDEBAR_HREFS = getVisibleAdminNavSections(
  requireCalendarDate("2026-07-01"),
  allOn,
  undefined,
  true,
).flatMap((section) => section.items.map((item) => item.href));

/** Every page in a registry, moved. */
function allMoved(pages: readonly AdminHubPage[] = ADMIN_PAGES): AdminHubPage[] {
  return pages.map((page) => ({ ...page, moved: true }));
}

const concrete = (registryPath: string) => registryPath.replace(/\[[^\]/]+\]/g, "x123");

/** The nine Club settings pages C12 part 2 (#4809) moved: old URL, hub URL. */
const SETTINGS_PART_2 = [
  ["/admin/modules", "/admin/settings/modules"],
  ["/admin/security", "/admin/settings/security"],
  ["/admin/access-roles", "/admin/settings/access-roles"],
  ["/admin/privacy-retention", "/admin/settings/privacy-retention"],
  ["/admin/club-time", "/admin/settings/club-time"],
  ["/admin/club-format", "/admin/settings/club-format"],
  ["/admin/environment", "/admin/settings/environment"],
  ["/admin/config-transfer", "/admin/settings/config-transfer"],
  ["/admin/integrations", "/admin/settings/integrations"],
] as const;

describe("activeAdminHref while the switch is off", () => {
  it("PREMISE: the Website, Finance, Rules, Help & system, Messages & email, Bookings, Members, Lodge and Club settings hubs have moved, nothing else has, and the sidebar still links the old URLs", () => {
    const moved = ADMIN_PAGES.filter((page) => page.moved);
    expect(moved.length).toBeGreaterThan(0);
    expect(new Set(moved.map((page) => page.hub))).toEqual(
      new Set(["website", "finance", "rules", "system", "messages", "bookings", "members", "lodge-ops", "settings"]),
    );
    // The hub landing is a new root (C13 #4810), not a page that moved.
    expect(
      ADMIN_PAGES.filter((page) => page.hub === "lodge-ops" && !page.moved).map((page) => page.id),
    ).toEqual(["lodge-ops-landing"]);
    // C12 (#4809): all sixteen Club settings pages. The settings landing is
    // unmoved, so it is not one of the sixteen.
    expect(ADMIN_PAGES.filter((page) => page.hub === "settings" && page.moved)).toHaveLength(16);
    expect(
      ADMIN_PAGES.filter((page) => !page.moved)
        .map((page) => page.id)
        .sort(),
    ).toEqual(
      [
        "dashboard",
        "bookings-landing",
        "rules-landing",
        "finance-landing",
        "members-landing",
        "lodge-ops-landing",
        "website-landing",
        "messages-landing",
        "system-landing",
        "settings-landing",
      ].sort(),
    );
    expect(SIDEBAR_HREFS).toContain("/admin/setup");
    for (const href of SETTINGS_PART_2.map(([oldUrl]) => oldUrl)) {
      expect(SIDEBAR_HREFS, href).toContain(href);
    }
    expect(SIDEBAR_HREFS).toContain("/admin/appearance");
    expect(SIDEBAR_HREFS).toContain("/admin/payments");
    expect(SIDEBAR_HREFS).toContain("/admin/fees");
    expect(SIDEBAR_HREFS).toContain("/admin/health");
    expect(SIDEBAR_HREFS).toContain("/admin/notices");
    expect(SIDEBAR_HREFS).toContain("/admin/members");
    expect(SIDEBAR_HREFS).toContain("/admin/bookings");
    expect(SIDEBAR_HREFS).toContain("/admin/booking-requests");
    expect(SIDEBAR_HREFS).toContain("/admin/book");
    expect(SIDEBAR_HREFS).toContain("/admin/bed-allocation");
    expect(SIDEBAR_HREFS).toContain("/admin/waitlist");
    expect(SIDEBAR_HREFS).toContain("/admin/display");
    expect(SIDEBAR_HREFS).toContain("/admin/lodges");
    expect(SIDEBAR_HREFS).toContain("/admin/hut-leaders");
    expect(SIDEBAR_HREFS).toContain("/admin/lodge");
    expect(SIDEBAR_HREFS.length).toBeGreaterThan(40);
    expect(SIDEBAR_HREFS.some((href) => href.includes("?"))).toBe(true);
  });

  it.each(SETTINGS_PART_2)(
    "lights the sidebar's %s link at that URL and at %s, and nothing else (C12 part 2 #4809)",
    (oldUrl, hubUrl) => {
      // Today's registry and today's sidebar: the link is still the old URL,
      // and the page is one page at either address.
      expect(activeAdminHref(oldUrl, SIDEBAR_HREFS)).toBe(oldUrl);
      expect(activeAdminHref(hubUrl, SIDEBAR_HREFS)).toBe(oldUrl);
      expect(activeAdminHref(`${hubUrl}/beneath`, SIDEBAR_HREFS)).toBe(oldUrl);
      // A lookalike beside the page is not the page.
      expect(activeAdminHref(`${hubUrl}-x`, SIDEBAR_HREFS)).toBe("");
    },
  );

  it("answers exactly as the sidebar did before C3, except a moved page's hub URL", () => {
    // A moved page's hub URL is the same page as its old URL. The pre-C3
    // comparison does not know that, so it is not part of this equality.
    const pathnames = ADMIN_PAGES.flatMap((page) => [
      concrete(page.oldPath),
      `${concrete(page.oldPath)}/beneath`,
      ...(page.moved ? [] : [concrete(page.hubPath)]),
    ]);
    pathnames.push("/admin", "/admin/", "/admin/nope", "/dashboard");
    const differ = pathnames.filter(
      (pathname) =>
        activeAdminHref(pathname, SIDEBAR_HREFS) !== legacyActiveHref(pathname, SIDEBAR_HREFS),
    );
    expect(differ).toEqual([]);
  });
});

describe("activeAdminHref over a moved registry", () => {
  const moved = allMoved();
  const page = (id: string) => moved.find((entry) => entry.id === id)!;

  it.each(ADMIN_PAGES.map((entry) => entry.id))(
    "reads %s's old URL and hub URL as one page, whichever the hrefs are written in",
    (id) => {
      const entry = page(id);
      const oldUrl = concrete(entry.oldPath);
      const hubUrl = concrete(entry.hubPath);
      for (const href of [oldUrl, hubUrl]) {
        expect(activeAdminHref(oldUrl, [href], moved)).toBe(href);
        expect(activeAdminHref(hubUrl, [href], moved)).toBe(href);
        expect(activeAdminHref(`${hubUrl}/beneath`, [href], moved)).toBe(href);
      }
    },
  );

  it("maps a dynamic hub path back through its segments, with what lies beneath it", () => {
    // `/admin/membership/members/[id]/merge` is the hub path of `/admin/members/[id]/merge`.
    expect(page("member-merge").hubPath).toBe("/admin/membership/members/[id]/merge");
    expect(
      activeAdminHref("/admin/membership/members/m-7/merge", ["/admin/members/m-7/merge"], moved),
    ).toBe("/admin/members/m-7/merge");
    expect(activeAdminHref("/admin/membership/members/m-7", ["/admin/members"], moved)).toBe(
      "/admin/members",
    );
    // A different record is a different page.
    expect(
      activeAdminHref("/admin/membership/members/m-8/merge", ["/admin/members/m-7/merge"], moved),
    ).toBe("");
  });

  it("still picks the deepest link, measured as one page however each href is written", () => {
    const hrefs = ["/admin/finance/xero", "/admin/xero/member-grouping", "/admin/xero"];
    expect(activeAdminHref("/admin/finance/xero/member-grouping", hrefs, moved)).toBe(
      "/admin/xero/member-grouping",
    );
    // The two spellings of Xero Sync tie; the first listed wins, as before.
    expect(activeAdminHref("/admin/xero", hrefs, moved)).toBe("/admin/finance/xero");
  });

  it("never lights a query link, as before", () => {
    const href = "/admin/bookings?unpaid=finished&checkOutTo=2026-07-01";
    expect(activeAdminHref("/admin/booking-desk/bookings", [href], moved)).toBe("");
    expect(activeAdminHref("/admin/bookings", [href], moved)).toBe("");
  });

  it("lights nothing at a hub root, which is no page (C13), nor at a prefix lookalike", () => {
    expect(activeAdminHref("/admin/finance", SIDEBAR_HREFS, moved)).toBe("");
    expect(activeAdminHref("/admin/booking-desk", SIDEBAR_HREFS, moved)).toBe("");
    expect(activeAdminHref("/admin/finance-x/payments", ["/admin/payments"], moved)).toBe("");
    // Matching stops at a segment boundary: Book on Behalf is not Bookings.
    expect(activeAdminHref("/admin/bookings", ["/admin/book"], moved)).toBe("");
    expect(activeAdminHref("/admin/booking-requests", ["/admin/book"], moved)).toBe("");
    expect(activeAdminHref("/admin/book", ["/admin/bookings"], moved)).toBe("");
    // C11 (#4808): the kiosk is not Lodges or Lodge Instructions, at either path.
    expect(activeAdminHref("/admin/lodge-ops", SIDEBAR_HREFS, moved)).toBe("");
    expect(activeAdminHref("/admin/lodge-ops/lodges", ["/admin/lodge"], moved)).toBe("");
    expect(activeAdminHref("/admin/lodge-ops/lodge-instructions", ["/admin/lodge"], moved)).toBe("");
    expect(activeAdminHref("/admin/lodge-ops/lodge", ["/admin/lodges", "/admin/lodge-instructions"], moved)).toBe("");
    // C12 part 1 (#4809): Club settings' root is no page either.
    expect(activeAdminHref("/admin/settings", SIDEBAR_HREFS, moved)).toBe("");
  });

  it("reads only MOVED pages: an unmoved page's hub path is served by nothing", () => {
    const onlyFinance = ADMIN_PAGES.map((entry) => ({
      ...entry,
      moved: entry.hub === "finance",
    }));
    expect(activeAdminHref("/admin/finance/payments", ["/admin/payments"], onlyFinance)).toBe(
      "/admin/payments",
    );
    expect(activeAdminHref("/admin/membership/members", ["/admin/members"], onlyFinance)).toBe(
      "",
    );
  });
});

describe("canonicalAdminPathname and servedAdminPathname", () => {
  const moved = allMoved();

  it("are the identity for every page that has not moved", () => {
    const unmoved = ADMIN_PAGES.filter((page) => !page.moved);
    expect(unmoved.length).toBeGreaterThan(0);
    for (const page of unmoved) {
      for (const url of [concrete(page.oldPath), concrete(page.hubPath)]) {
        expect(canonicalAdminPathname(url)).toBe(url);
        expect(servedAdminPathname(url, false)).toBe(url);
        expect(servedAdminPathname(url, true)).toBe(url);
      }
    }
  });

  it("reads a moved Website page's hub URL as its old URL while the switch is off", () => {
    const moved = ADMIN_PAGES.filter((page) => page.moved);
    expect(moved.length).toBeGreaterThan(0);
    for (const page of moved) {
      const oldUrl = concrete(page.oldPath);
      const hubUrl = concrete(page.hubPath);
      expect(canonicalAdminPathname(hubUrl)).toBe(oldUrl);
      expect(servedAdminPathname(hubUrl, false)).toBe(oldUrl);
      expect(servedAdminPathname(oldUrl, false)).toBe(oldUrl);
      expect(servedAdminPathname(oldUrl, true)).toBe(hubUrl);
    }
  });

  it.each(ADMIN_PAGES.map((page) => page.id))(
    "give %s's old form as the key, and the served form in each switch state",
    (id) => {
      const page = moved.find((entry) => entry.id === id)!;
      const oldUrl = concrete(page.oldPath);
      const hubUrl = concrete(page.hubPath);
      for (const url of [oldUrl, hubUrl]) {
        expect(canonicalAdminPathname(url, moved)).toBe(oldUrl);
        expect(canonicalAdminPathname(`${url}/beneath`, moved)).toBe(`${oldUrl}/beneath`);
        expect(servedAdminPathname(url, false, moved)).toBe(oldUrl);
        expect(servedAdminPathname(url, true, moved)).toBe(hubUrl);
        expect(servedAdminPathname(`${url}/beneath`, true, moved)).toBe(`${hubUrl}/beneath`);
      }
    },
  );

  it("leave a non-admin path and an unmoved page alone", () => {
    const onlyFinance = ADMIN_PAGES.map((entry) => ({ ...entry, moved: entry.hub === "finance" }));
    for (const url of ["/", "/dashboard", "/finance", "/admin/members", "/admin/membership/members"]) {
      expect(canonicalAdminPathname(url, onlyFinance)).toBe(url);
      expect(servedAdminPathname(url, true, onlyFinance)).toBe(url);
    }
  });

  it("keep admin help on its old-path keys at a moved page's hub URL", () => {
    // The help widget's admin surface reads the pathname through
    // canonicalAdminPathname; without it a hub URL would fall back to the default.
    const fallback = getContextualHelp("/admin/no-such-page", "admin");
    const differ = moved.flatMap((page) => {
      const oldUrl = concrete(page.oldPath);
      const hubUrl = concrete(page.hubPath);
      const want = getContextualHelp(oldUrl, "admin");
      return getContextualHelp(canonicalAdminPathname(hubUrl, moved), "admin") === want
        ? []
        : [page.id];
    });
    expect(differ).toEqual([]);
    // PREMISE: the raw hub URL really would lose the page's help.
    expect(getContextualHelp("/admin/finance/payments", "admin")).toBe(fallback);
    expect(getContextualHelp("/admin/payments", "admin")).not.toBe(fallback);
  });
});

// ---------------------------------------------------------------------------
// Census: the sidebar's active state comes from the registry, never from a raw
// comparison of the pathname with an href.
// ---------------------------------------------------------------------------

describe("no admin active-state check compares raw hrefs", () => {
  const ROOT = process.cwd();
  const read = (file: string) => stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
  const sourceFiles = (dir: string): string[] =>
    fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        return entry.name === "__tests__" || entry.name === "node_modules" ? [] : sourceFiles(rel);
      }
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [rel] : [];
    });

  it("the sidebar reads usePathname() once and hands it only to activeAdminHref", () => {
    const source = read("src/components/admin-sidebar.tsx");
    expect(source).toMatch(/const pathname = usePathname\(\);/);
    expect(source).toMatch(/activeAdminHref\(\s*pathname,/);
    const rest = source
      .replace(/const pathname = usePathname\(\);/, "")
      .replace(/activeAdminHref\(\s*pathname,/, "");
    expect(rest).not.toMatch(/\bpathname\b/);
  });

  it("no admin component compares a pathname with a literal admin page path", () => {
    const files = [...sourceFiles("src/components"), ...sourceFiles("src/app/(admin)")];
    expect(files.length).toBeGreaterThan(200);
    // `pathname === "/admin/x"`, `"/admin/x" === pathname`, `pathname.startsWith("/admin/x")`.
    const RAW =
      /\b[pP]athname\s*[!=]==\s*["'`]\/admin\/|["'`]\/admin\/[^"'`]*["'`]\s*[!=]==\s*\w*[pP]athname\b|\b[pP]athname\??\.startsWith\(\s*["'`]\/admin\//;
    const offenders = files.filter((file) => RAW.test(read(file)));
    expect(offenders).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  /**
   * Every `usePathname()` reader in production code, and how it treats a moved
   * admin page. While the switch is off the server render reads the rewrite's
   * destination (the hub path) and the browser the old URL, so a reader whose
   * output depends on the path must go through the registry or the two renders
   * split. A new reader fails here until it is classified.
   */
  const PATHNAME_READERS: Record<
    string,
    {
      kind: "canonical" | "served" | "sidebar" | "normalised-by-surface" | "path-agnostic";
      why: string;
    }
  > = {
    "src/hooks/use-admin-list-url-sync.ts": {
      kind: "served",
      why: "the admin lists' address sync (Members, Payments, Subscriptions, Refund Requests, Member Applications, Membership Cancellations, Audit Log and the booking-request panels): compares the shown address with the adminHref-built target to skip a router.replace to it; both address forms of a page count as already there",
    },
    "src/components/admin-sidebar.tsx": {
      kind: "sidebar",
      why: "the active link: activeAdminHref compares in canonical form (the test above)",
    },
    "src/components/admin-sidebar-controls.tsx": {
      kind: "sidebar",
      why: "C14 hub-menu highlight. The href is hubRoot, and HubMenuLinks mounts only while ADMIN_HUBS_LIVE, when the hub path is the one being served",
    },
    "src/components/help-widget/help-widget.tsx": {
      kind: "normalised-by-surface",
      why: "help content, the chat request and diagnostics; help-widget-admin.tsx passes canonicalAdminPathname, and the other surfaces never render under /admin",
    },
    "src/components/nav-bar.tsx": {
      kind: "served",
      why: "the profile link's return-to URL; rendered in the admin layout",
    },
    "src/app/(admin)/admin/finance/xero/page.tsx": {
      kind: "served",
      why: "currentXeroPath, the return-to URL in its record links",
    },
    "src/app/(admin)/admin/finance/xero/_components/operations-panel.tsx": {
      kind: "served",
      why: "router.replace targets for the filter state",
    },
    "src/app/(admin)/admin/finance/xero/_components/inbound-events-panel.tsx": {
      kind: "served",
      why: "router.replace targets for the filter state",
    },
    "src/components/website-mobile-menu.tsx": {
      kind: "path-agnostic",
      why: "public website and (public) layout chrome only, never under /admin",
    },
    "src/components/website-footer-shell.tsx": {
      kind: "path-agnostic",
      why: "the public website and (public) layout footer only, never under /admin",
    },
    "src/components/website-nav-links.tsx": {
      kind: "path-agnostic",
      why: "public website and (public) layout chrome only, never under /admin",
    },
    "src/components/analytics-consent.tsx": {
      kind: "path-agnostic",
      why: "public website chrome only, and isAnalyticsEligiblePath refuses every admin path",
    },
  };

  it("classifies every usePathname() reader in production code", () => {
    const readers = sourceFiles("src")
      .filter((file) => /\busePathname\s*\(/.test(read(file)))
      .sort();
    expect(readers).toEqual(Object.keys(PATHNAME_READERS).sort());
  }, CENSUS_TIMEOUT_MS);

  it("puts every admin-path-dependent reader's value through the registry", () => {
    const problems: string[] = [];
    for (const [file, { kind }] of Object.entries(PATHNAME_READERS)) {
      const source = read(file);
      const calls = source.match(/\busePathname\s*\(/g)?.length ?? 0;
      if (kind === "canonical" || kind === "served") {
        const helper = kind === "canonical" ? "canonicalAdminPathname" : "servedAdminPathname";
        const wrapped =
          source.match(new RegExp(`\\b${helper}\\(\\s*usePathname\\(\\s*\\)`, "g"))?.length ?? 0;
        if (wrapped !== calls) problems.push(`${file}: ${calls - wrapped} usePathname() not through ${helper}`);
      }
      if (kind === "normalised-by-surface") {
        if (!/normalisePathname\s*\?\s*normalisePathname\(\s*rawPathname\s*\)/.test(source)) {
          problems.push(`${file}: does not apply normalisePathname to usePathname()`);
        }
        const admin = read("src/components/help-widget/help-widget-admin.tsx");
        if (!/normalisePathname=\{\s*canonicalAdminPathname\s*\}/.test(admin)) {
          problems.push("help-widget-admin.tsx: does not pass canonicalAdminPathname");
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
