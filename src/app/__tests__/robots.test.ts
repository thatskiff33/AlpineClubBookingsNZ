import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
 * `public/robots.txt` this route replaced, less `/register` and
 * `/reset-password`: both pages answer with `noindex`, which a disallowed
 * crawler never sees (ALP-1038).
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
  "/chores",
  "/membership-cancellation",
  "/api/",
  "/login",
  "/forgot-password",
  "/change-password",
  "/verify-email",
  "/confirm-email-change",
];

/** Signed-in pages that say `noindex` too; robots.txt may disallow them. */
const PRIVATE_NOINDEX_ROUTES = new Set(["/admin/system/testing/route-error"]);

/**
 * The noindex pages robots.txt must keep disallowed, because loading one
 * spends the token in its address: the page's script goes, with no click, to
 * a GET under `/api/auth/` that changes the member's sign-in details. A
 * crawler that runs scripts and was let in to read the `noindex` would be one
 * rule (`Disallow: /api/`) away from spending a member's token, so these stay
 * out of reach and their `noindex` goes unseen by a crawler that obeys
 * robots.txt.
 *
 * This list is the record, and a person keeps it. Take a page off it, and its
 * rule out of `robots.ts`, only after reading what the page and everything it
 * imports do on load, once a button spends its token instead (Sekreton
 * ALP-1041). A page that still spends on load in a way `NAVIGATES_TO_API`
 * cannot see belongs here just the same.
 *
 * Not on the list, and fetchable since ALP-1031: `/booking-requests/verify/`,
 * where a component the page imports calls `fetch` on a GET under `/api/` that
 * marks the request verified. It changes no sign-in detail, and ALP-1041
 * covers it too.
 */
const SPENDS_TOKEN_ON_LOAD = ["/confirm-email-change", "/verify-email"];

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

/** Metadata that says `noindex`, in either form Next.js accepts. */
const SAYS_NOINDEX = /\bindex:\s*false\b|\brobots:\s*[`'"][^`'"]*noindex/;

/** Whether `source` matches outside its comments, so describing a line does not count. */
function codeMatches(pattern: RegExp, source: string): boolean {
  // The cheap test first: stripping every page's comments is the slow part.
  return pattern.test(source) && pattern.test(stripComments(source));
}

/**
 * Every page or layout under `src/app` whose metadata says `noindex`: its
 * address, with route groups dropped and each dynamic segment filled in, and
 * whether the page file beside it navigates to `/api/`.
 */
function noindexRoutes(): Array<{ route: string; navigatesToApi: boolean }> {
  const appDir = join(process.cwd(), "src", "app");
  const routes = new Map<string, boolean>();
  for (const entry of readdirSync(appDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/^(page|layout)\.tsx$/.test(entry.name)) continue;
    if (!codeMatches(SAYS_NOINDEX, readFileSync(join(entry.parentPath, entry.name), "utf8"))) continue;
    const segments = relative(appDir, entry.parentPath)
      .split(/[\\/]/)
      .filter((segment) => segment !== "" && !/^\(.*\)$/.test(segment))
      .map((segment) => segment.replace(/^\[(?:\.\.\.)?(.+)\]$/, "a-$1"));
    const page = join(entry.parentPath, "page.tsx");
    routes.set(
      `/${segments.join("/")}`,
      existsSync(page) && codeMatches(NAVIGATES_TO_API, readFileSync(page, "utf8")),
    );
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
        "/lodge-maintenance/a-token",
        "/register",
        "/reset-password",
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

  // Proof that the tripwire still reads the real pages, so the test above
  // cannot pass because it went blind. If this fails while a page still spends
  // its token on load (its script moved to another file, say), teach the
  // pattern or change this expectation; leave the page on
  // `SPENDS_TOKEN_ON_LOAD`. It comes off both only once a button spends the
  // token (Sekreton ALP-1041).
  it("still finds the two auth link pages that go to /api/ on load", () => {
    const found = noindexRoutes()
      .filter(({ navigatesToApi }) => navigatesToApi)
      .map(({ route }) => route);
    expect(found).toEqual(expect.arrayContaining(["/confirm-email-change", "/verify-email"]));
  });

  // The pattern is checked on its own as well.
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

  // The emailed link is the address that gets shared, so the query form is the
  // one that must be fetchable.
  it("lets a crawler fetch a password reset link, so it sees the noindex", () => {
    expect(crawlerMayFetch("/reset-password?token=a-token")).toBe(true);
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
    // Dropping the `/register` and `/reset-password` rules must not open the
    // routes that spend an auth token, nor the other auth screens.
    "/api/auth/reset-password",
    "/api/auth/verify-email?token=a-token",
    "/api/auth/confirm-email-change?token=a-token",
    "/login",
    "/login/magic?token=a-token",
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
