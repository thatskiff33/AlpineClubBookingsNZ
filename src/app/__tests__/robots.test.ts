import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("keeps every rule the static file had, in the same order", () => {
    const rule = onlyRule();
    expect(rule.userAgent).toBe("*");
    expect(rule.allow).toBe("/");
    expect(rule.disallow).toEqual(PREVIOUS_DISALLOW);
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
