import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * #5660: the sitemap must name the club's live address. It was prerendered at
 * build, where NEXTAUTH_URL is unset, so every URL in it named the safe
 * default's host. `CLUB_PUBLIC_URL` is read when its module loads, so each case
 * loads the modules afresh under the setting it stubs.
 */
describe("sitemap.xml", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is generated per request, so the build's missing setting is never baked in", async () => {
    const sitemapModule = await import("../sitemap");
    expect(sitemapModule.dynamic).toBe("force-dynamic");
  });

  it("does not report the request time as every page's last edit", async () => {
    const { default: sitemap } = await import("../sitemap");
    for (const entry of sitemap()) expect(entry.lastModified).toBeUndefined();
  });

  it("lists the pages under the configured site address, as a bare origin", async () => {
    vi.stubEnv("NEXTAUTH_URL", "https://bookings.club.example/");
    vi.resetModules();
    const { default: sitemap } = await import("../sitemap");

    const urls = sitemap().map((entry) => entry.url);
    expect(urls[0]).toBe("https://bookings.club.example");
    expect(urls).toContain("https://bookings.club.example/join");
    for (const url of urls) {
      const parsed = new URL(url);
      expect(parsed.origin).toBe("https://bookings.club.example");
      expect(parsed.pathname).toMatch(/^\/(?!\/)/);
    }
  });
});
