import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appRouteFiles } from "@/lib/__tests__/support/app-route-files";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { crawlerMayFetch } from "@/test/robots-precedence";
import robots, { dynamic } from "../robots";

/**
 * #5660 follow-up: robots.txt was a static file naming
 * `https://example.org/sitemap.xml`, so every deployment pointed crawlers at
 * another site's sitemap. It is now a route that names the configured site
 * address, or no sitemap at all when there is none.
 */

/**
 * Every `Disallow:` line, in order. These are the lines of the static
 * `public/robots.txt` this route replaced, less `/register`, `/chores`,
 * `/reset-password`, `/verify-email` and `/confirm-email-change`: a disallowed
 * crawler never sees their `noindex`.
 */
const EXPECTED_DISALLOW = [
  "/admin/",
  "/dashboard",
  "/bookings",
  "/profile",
  "/book",
  "/nominations",
  "/finance",
  "/lodge",
  "/membership-cancellation",
  "/api/",
  "/login",
  "/forgot-password",
  "/change-password",
];

/** Signed-in pages that say `noindex` too; robots.txt may disallow them. */
const PRIVATE_NOINDEX_ROUTES = new Set([
  "/admin/system/testing/route-error",
  // Signed-out visitors are redirected to login before seeing the metadata.
  "/membership-cancellation/a-token",
  "/nominations/a-token",
]);

/**
 * The noindex pages robots.txt must keep disallowed, because loading one
 * spends the token in its address without a click. None does today: every
 * emailed link waits for a button (`INV-AUTH-017`), and
 * `email-link-click-to-spend.test.tsx` holds the four that once did not.
 *
 * This list is the record, and a person keeps it. A page that must spend on
 * load goes on it, with its rule in `robots.ts`, because `Disallow: /api/`
 * would otherwise be all that stands between a crawler that runs scripts and a
 * member's token. That holds even if `NAVIGATES_TO_API` cannot see how the
 * page spends.
 */
const SPENDS_TOKEN_ON_LOAD: string[] = [];

/**
 * A script that sends the browser to an address under `/api/`: by setting
 * `location` or `location.href`, or by calling `location.assign`,
 * `location.replace`, `router.push` or `router.replace`, with the address
 * written out. It is a tripwire for those ways of spending a token on load,
 * not a proof that a page spends nothing: it does not see `fetch`, a sign-in
 * call, an address built elsewhere, or anything in a file the page imports.
 * So it can only add to `SPENDS_TOKEN_ON_LOAD`.
 */
const NAVIGATES_TO_API =
  /(?:\blocation(?:\.href)?\s*=|\blocation\.(?:assign|replace)\(|\brouter\.(?:push|replace)\()\s*[`'"]\/api\//;

/**
 * Metadata that says `noindex`, in either form Next.js accepts. Loose, for
 * finding pages: `token-link-pages-noindex.test.ts` holds the strict check.
 */
const SAYS_NOINDEX = /\bindex:\s*false\b|\brobots:\s*[`'"][^`'"]*noindex/;

/** Whether `source` matches outside its comments, so describing a line does not count. */
function codeMatches(pattern: RegExp, source: string): boolean {
  // The cheap test first: stripping every page's comments is the slow part.
  return pattern.test(source) && pattern.test(stripComments(source));
}

/** Whether the page beside `file` navigates to `/api/`; null if `file` does not say noindex. */
function noindexPageNavigatesToApi(file: string): boolean | null {
  if (!codeMatches(SAYS_NOINDEX, readFileSync(file, "utf8"))) return null;
  const page = join(dirname(file), "page.tsx");
  return existsSync(page) && codeMatches(NAVIGATES_TO_API, readFileSync(page, "utf8"));
}

/**
 * Every page or layout under `src/app` whose metadata says `noindex`: its
 * address, with route groups dropped and each dynamic segment filled in, and
 * whether the page file beside it navigates to `/api/`.
 */
function noindexRoutes(): Array<{ route: string; navigatesToApi: boolean }> {
  const routes = new Map<string, boolean>();
  for (const { file, route } of appRouteFiles()) {
    const navigatesToApi = noindexPageNavigatesToApi(file);
    if (navigatesToApi !== null) routes.set(route, navigatesToApi);
  }
  return [...routes]
    .filter(([route]) => !PRIVATE_NOINDEX_ROUTES.has(route))
    .map(([route, navigatesToApi]) => ({ route, navigatesToApi }))
    .sort((a, b) => a.route.localeCompare(b.route));
}

/** The noindex pages a crawler should be able to fetch. */
function crawlableNoindexRoutes(): string[] {
  return noindexRoutes()
    .map(({ route }) => route)
    .filter((route) => !SPENDS_TOKEN_ON_LOAD.includes(route));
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

  it("disallows exactly the expected prefixes, in the same order", () => {
    const rule = onlyRule();
    expect(rule.userAgent).toBe("*");
    expect(rule.disallow).toEqual(EXPECTED_DISALLOW);
  });

  // A page that answers with `noindex` is only kept out of an index if
  // robots.txt lets a crawler fetch it; a disallowed URL can still be listed,
  // without its content, from a link shared elsewhere. Found from the source so
  // a page added later is checked too, under whichever prefix it lands.
  it.each(crawlableNoindexRoutes())("lets a crawler fetch %s, so it sees the noindex", (path) => {
    expect(crawlerMayFetch(path)).toBe(true);
  });

  it("finds the noindex pages behind a longer disallow prefix, and the auth link pages", () => {
    expect(crawlableNoindexRoutes()).toEqual(
      expect.arrayContaining([
        "/booking-requests/respond/a-token",
        "/chores/a-token",
        "/family-invite/a-token",
        "/pay/a-token",
        "/lodge-maintenance/a-token",
        "/register",
        "/reset-password",
        "/verify-email",
        "/confirm-email-change",
        "/login/magic",
        "/booking-requests/verify/a-token",
      ]),
    );
  });

  // One way only, on purpose. A page the pattern finds must be listed, and so
  // disallowed. A listed page it does not find stays listed: moving the script
  // to another file hides it from the pattern without making the page safe, and
  // a failure here would push its author to let crawlers in.
  it("lists every noindex page whose script navigates to /api/", () => {
    const found = noindexRoutes()
      .filter(({ navigatesToApi }) => navigatesToApi)
      .map(({ route }) => route);
    expect(SPENDS_TOKEN_ON_LOAD).toEqual(expect.arrayContaining(found));
  });

  it("lists only pages that exist and say noindex", () => {
    expect(noindexRoutes().map(({ route }) => route)).toEqual(expect.arrayContaining(SPENDS_TOKEN_ON_LOAD));
  });

  // No real page trips the wire today, so this fixture and the cases below are
  // what prove it works.
  it("reads the page beside a noindex layout", () => {
    const dir = mkdtempSync(join(tmpdir(), "robots-noindex-"));
    try {
      const layout = join(dir, "layout.tsx");
      const page = join(dir, "page.tsx");
      writeFileSync(layout, "export const metadata = { robots: { index: false } };");
      expect(noindexPageNavigatesToApi(layout)).toBe(false);
      writeFileSync(page, "location.href = `/api/auth/x?token=${token}`;");
      expect(noindexPageNavigatesToApi(layout)).toBe(true);
      expect(noindexPageNavigatesToApi(page)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it.each([
    "window.location.href = `/api/auth/verify-email?token=${token}`;",
    'window.location.href="/api/auth/confirm-email-change?token=" + token;',
    "window.location.assign('/api/x');",
    "window.location.replace(`/api/x`);",
    'window.location = "/api/x";',
    'location.href = "/api/x";',
    'router.push("/api/x");',
    "router.replace(`/api/x/${token}`);",
  ])("sees the navigation in %s", (line) => {
    expect(codeMatches(NAVIGATES_TO_API, line)).toBe(true);
  });

  it.each([
    'fetch("/api/auth/password-policy");',
    'window.location.href = "/login";',
    'router.push("/dashboard");',
    'if (location.pathname === "/api/x") return;',
    "// was: window.location.href = `/api/auth/verify-email?token=${token}`;",
  ])("does not count %s as navigating to /api/", (line) => {
    expect(codeMatches(NAVIGATES_TO_API, line)).toBe(false);
  });

  it.each([
    "robots: { index: false, follow: false },",
    "robots: { index:false },",
    'robots: "noindex, nofollow",',
  ])("reads %s as noindex", (line) => {
    expect(codeMatches(SAYS_NOINDEX, line)).toBe(true);
  });

  it.each([
    "robots: { index: true },",
    'robots: "index, follow",',
    "const index = false;",
    "// robots: { index: false } would hide this page",
  ])("does not read %s as noindex", (line) => {
    expect(codeMatches(SAYS_NOINDEX, line)).toBe(false);
  });

  it.each(SPENDS_TOKEN_ON_LOAD)("keeps %s out of a crawler's reach, token or not", (path) => {
    expect(crawlerMayFetch(path)).toBe(false);
    expect(crawlerMayFetch(`${path}?token=a-token`)).toBe(false);
  });

  // The emailed link is the address that gets shared, so the form with the
  // token is the one that must be fetchable.
  it.each([
    "/reset-password?token=a-token",
    "/verify-email?token=a-token",
    "/confirm-email-change?token=a-token",
    "/login/magic?token=a-token",
    "/booking-requests/verify/a-token",
  ])("lets a crawler fetch the emailed link %s, so it sees the noindex", (link) => {
    expect(crawlerMayFetch(link)).toBe(true);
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
    // Opening the emailed pages must not open the routes that spend their
    // tokens, nor the other auth screens.
    "/api/auth/reset-password",
    "/api/auth/verify-email?token=a-token",
    "/api/auth/confirm-email-change?token=a-token",
    "/login",
    "/login?callbackUrl=%2Fdashboard",
    "/login/verify",
    "/membership-cancellation/a-token",
    "/nominations/a-token",
    "/forgot-password",
    "/change-password",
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
