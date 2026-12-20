import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { crawlerMayFetch } from "@/test/robots-precedence";
import robots, { dynamic } from "../robots";

/**
 * #5660 follow-up: robots.txt was a static file naming
 * `https://example.org/sitemap.xml`, so every deployment pointed crawlers at
 * another site's sitemap. It is now a route that names the configured site
 * address, or no sitemap at all when there is none.
 */

/** The `Disallow:` lines of the static `public/robots.txt` this route replaced. */
const PREVIOUS_DISALLOW = [
  "/admin/",
  "/dashboard",
  "/bookings",
  "/profile",
  "/book",
  "/nominations",
  "/finance",
  "/lodge",
  "/chores",
  "/membership-cancellation",
  "/api/",
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/change-password",
  "/verify-email",
  "/confirm-email-change",
];

/** Signed-in pages that say `noindex` too; robots.txt may disallow them. */
const PRIVATE_NOINDEX_ROUTES = new Set(["/admin/system/testing/route-error"]);

/**
 * The address of every page or layout under `src/app` whose metadata says
 * `index: false`, with route groups dropped and each dynamic segment filled in.
 */
function noindexRoutes(): string[] {
  const appDir = join(process.cwd(), "src", "app");
  const routes = new Set<string>();
  for (const entry of readdirSync(appDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/^(page|layout)\.tsx$/.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    if (!readFileSync(file, "utf8").includes("index: false")) continue;
    const segments = relative(appDir, entry.parentPath)
      .split(/[\\/]/)
      .filter((segment) => segment !== "" && !/^\(.*\)$/.test(segment))
      .map((segment) => segment.replace(/^\[(?:\.\.\.)?(.+)\]$/, "a-$1"));
    routes.add(`/${segments.join("/")}`);
  }
  return [...routes].filter((route) => !PRIVATE_NOINDEX_ROUTES.has(route)).sort();
}

function onlyRule() {
  const { rules } = robots();
  expect(Array.isArray(rules)).toBe(false);
  return rules as Exclude<typeof rules, unknown[]>;
}

describe("crawlerMayFetch", () => {
  it("lets allow win an equal-length tie", () => {
    expect(crawlerMayFetch("/a/b", { userAgent: "*", allow: "/a", disallow: "/a" })).toBe(true);
  });

  it("uses the longest matching prefix on either side", () => {
    const rules = { userAgent: "*", allow: ["/", "/a/b"], disallow: "/a" };
    expect(crawlerMayFetch("/a/b/c", rules)).toBe(true);
    expect(crawlerMayFetch("/a/c", rules)).toBe(false);
  });

  it.each(["/a/*", "/a$"])("rejects unsupported rule %s", (disallow) => {
    expect(() => crawlerMayFetch("/a", { userAgent: "*", disallow })).toThrow(/wildcard/);
  });
});

// noindexRoutes() reads every page and layout under src/app (#5439).
describe("robots.txt", { timeout: CENSUS_TIMEOUT_MS }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is generated per request, so the build's missing setting is never baked in", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("keeps every disallow rule the static file had, in the same order", () => {
    const rule = onlyRule();
    expect(rule.userAgent).toBe("*");
    expect(rule.disallow).toEqual(PREVIOUS_DISALLOW);
  });

  // A page that answers with `noindex` is only kept out of an index if
  // robots.txt lets a crawler fetch it; a disallowed URL can still be listed,
  // without its content, from a link shared elsewhere. Found from the source so
  // a page added later is checked too, under whichever prefix it lands.
  it.each(noindexRoutes())("lets a crawler fetch %s, so it sees the noindex", (path) => {
    expect(crawlerMayFetch(path)).toBe(true);
  });

  it("finds the noindex pages behind a longer disallow prefix", () => {
    expect(noindexRoutes()).toEqual(
      expect.arrayContaining(["/booking-requests/respond/a-token", "/lodge-maintenance/a-token"]),
    );
  });

  // The allow rules that reopen those pages must not reopen their neighbours.
  it.each([
    "/book",
    "/book/new",
    "/bookings",
    "/bookings/an-id",
    "/lodge",
    "/lodge/kiosk",
    "/lodge-roster",
    "/lodge-instructions",
    "/admin/",
    "/api/booking-requests/verify/a-token",
    "/api/booking-requests/respond/a-token",
    "/api/lodge-maintenance/a-token",
    "/reset-password",
  ])("keeps %s disallowed", (path) => {
    expect(crawlerMayFetch(path)).toBe(false);
  });

  it("names the sitemap at the configured site address, as a bare origin", () => {
    vi.stubEnv("NEXTAUTH_URL", "https://club.example.org/app/");
    expect(robots().sitemap).toBe("https://club.example.org/sitemap.xml");
  });

  it.each([
    ["unset", undefined],
    ["blank", "  "],
    ["not a URL", "club.example.org"],
  ])("names no sitemap when the site address is %s, rather than another site's", (_label, setting) => {
    vi.stubEnv("NEXTAUTH_URL", setting);
    expect(robots()).not.toHaveProperty("sitemap");
  });

  // A static file at the same address would conflict with this route and bring
  // back the hard-coded sitemap address.
  it("has no static public/robots.txt competing with the route", () => {
    expect(existsSync(join(process.cwd(), "public", "robots.txt"))).toBe(false);
  });
});
