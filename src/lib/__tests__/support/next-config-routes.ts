import { vi } from "vitest";
import type { NextConfig } from "next";
import {
  unstable_getResponseFromNextConfig,
  getRedirectUrl,
  getRewrittenUrl,
  isRewrite,
} from "next/experimental/testing/server";

/**
 * The real `next.config.ts`, and a URL resolved through Next's own config
 * pipeline (`unstable_getResponseFromNextConfig`, which calls the real
 * `loadCustomRoutes()`), for the suites that prove the admin hub redirects and
 * rewrites (epic #4468): `next-config-admin-hub-urls.test.ts` and the retired
 * redirect-only pages' suites (C18 #4815).
 */

export type NextConfigWithRoutes = NextConfig & {
  redirects: NonNullable<NextConfig["redirects"]>;
  rewrites: NonNullable<NextConfig["rewrites"]>;
};

/**
 * The real `next.config.ts`, loaded fresh. With `live`, the hubs switch reads
 * that value. Nothing else is replaced.
 */
export async function loadNextConfig(
  options: { live?: boolean } = {},
): Promise<NextConfigWithRoutes> {
  vi.resetModules();
  vi.doUnmock("@/lib/admin-hubs/release");
  if (options.live !== undefined) {
    vi.doMock("@/lib/admin-hubs/release", () => ({ ADMIN_HUBS_LIVE: options.live }));
  }
  return (await import("../../../../next.config")).default as NextConfigWithRoutes;
}

export type NextConfigOutcome =
  | { kind: "redirect"; status: number; url: string }
  | { kind: "rewrite"; url: string }
  | { kind: "none" };

/** Path plus query, the query re-serialised, so `%20` and `+` compare alike. */
function canonical(target: string): string {
  const parsed = new URL(target, "https://example.org");
  const search = new URLSearchParams(parsed.search).toString();
  return search ? `${parsed.pathname}?${search}` : parsed.pathname;
}

/** What Next answers for `url` (a path, with any query) under `nextConfig`. */
export async function resolveThroughNextConfig(
  nextConfig: NextConfig,
  url: string,
): Promise<NextConfigOutcome> {
  const response = await unstable_getResponseFromNextConfig({
    url: `https://example.org${url}`,
    nextConfig,
  });
  const redirect = getRedirectUrl(response);
  if (redirect) return { kind: "redirect", status: response.status, url: canonical(redirect) };
  if (isRewrite(response)) return { kind: "rewrite", url: canonical(getRewrittenUrl(response)!) };
  return { kind: "none" };
}
