import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function onlyRule() {
  const { rules } = robots();
  expect(Array.isArray(rules)).toBe(false);
  return rules as Exclude<typeof rules, unknown[]>;
}

describe("robots.txt", () => {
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

  // Public pages that answer with `noindex`. A crawler only sees that answer if
  // robots.txt lets it fetch the page; a disallowed URL can still be listed,
  // without its content, from a link shared elsewhere. `/booking-requests` and
  // `/school-bookings` are checked with their noindex, in
  // `src/lib/__tests__/booking-requests-noindex.test.ts`.
  it.each([
    "/lodge-maintenance/a-token",
    "/join/a-code",
    "/join/verify/a-token",
    "/hut-leader-instructions",
    "/display",
    "/pay/a-token",
  ])("lets a crawler fetch %s, so it sees the noindex", (path) => {
    expect(crawlerMayFetch(path)).toBe(true);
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
