import { randomUUID } from "node:crypto";
import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { ASSET_NOT_FOUND_REWRITES } from "./src/lib/asset-url-404";
import { buildAdminUrlRules } from "./src/lib/admin-hubs";
import { ADMIN_HUBS_LIVE } from "./src/lib/admin-hubs/release";
import { PUBLIC_WEBSITE_NONCE_SEED_ENV_VAR } from "./src/lib/release-nonce-seed";
import { APP_VERSION_ENV_VAR } from "./src/lib/app-version";
import { SKIP_BUILD_TYPECHECK_ENV_VAR, SKIP_BUILD_TYPECHECK_ON } from "./src/lib/skip-build-typecheck";
import { version } from "./package.json";

/**
 * The last-resort seed for the public website's fixed CSP nonce (#2352 slice-1
 * review, F3/F9).
 *
 * `src/lib/release-nonce.ts` is imported by TWO bundles — the proxy/middleware
 * entry and the app-server graph — and Next compiles those separately, so its
 * module-level memo exists twice in one process. With a release identifier both
 * copies digest the same value and agree. With NEITHER `RELEASE_ID` nor
 * `GIT_COMMIT_SHA` readable, each copy used to mint its own random value, and the
 * two then disagreed: the proxy published one nonce in the policy while
 * `(website)/layout.tsx` stamped another onto the analytics `<Script nonce>`, so
 * with the analytics module on, GA was refused on every public page. The docblock
 * claimed the fallback "keeps a single-process deployment self-consistent", which
 * was simply not true — there is no single instance to be consistent with.
 *
 * `env` in this file is the fix, because Next applies it through the DefinePlugin
 * defines that every compiler shares (`next/dist/build/define-env.js` spreads
 * `getNextConfigEnv(config)` into the base defines). So the literal below is
 * substituted into both bundles at build time and the two agree by construction,
 * with no environment variable to forget.
 *
 * **Measured, not assumed.** On a `docker build` of this branch with neither
 * `RELEASE_ID` nor `GIT_COMMIT_SHA` passed, both server chunks came out carrying
 * the SAME literal and no surviving `process.env` read:
 * `.next/server/chunks/[root-of-the-server]__*.js` (which holds the proxy — it
 * contains `isPublicWebsitePath`) and `.next/server/chunks/ssr/[root-of-the-server]__*.js`
 * (the app graph) both contained
 * `let r = "build:c98caf18-…".trim(); return r ? { … source: "build-seed" }`.
 * Re-run that grep if this file's `env` block is ever touched, and grep the same
 * two chunks for the `package.json` version too (#4985): `getAppVersion()` must
 * leave that literal behind, not a surviving `process.env` read.
 *
 * One artefact of the same measurement, recorded so nobody reads it as a bug: Next
 * evaluates this config MORE THAN ONCE per build, so `.next/required-server-files.json`
 * carries a different seed from the one substituted into the code. Nothing reads it
 * — the substitution leaves no runtime lookup behind — and if a future Next did read
 * it, both bundles would read the same one. It is only ever a red herring when
 * grepping the build output.
 *
 * Random rather than a constant on purpose: a hard-coded seed would make the nonce
 * publicly known, which is the `unsafe-inline`-in-all-but-name outcome the owner
 * rejected in D1. Random per BUILD, so it is still one value per release.
 */
function resolvePublicWebsiteNonceSeed(): string {
  return (
    process.env.RELEASE_ID?.trim() ||
    process.env.GIT_COMMIT_SHA?.trim() ||
    `build:${randomUUID()}`
  );
}

const nextConfig: NextConfig = {
  // Both values identify the build, so both are stamped here once and reach
  // every compiler (see the docblock above). `APP_VERSION` is the `package.json`
  // version (#4985): the production image runs `node server.js` with no package
  // manager, so the version variable npm and pnpm set for scripts was never
  // there and every release reported "0.1.0". Read it only through
  // `getAppVersion()`.
  // Next defines every `env` key for the client compiler too, so a value reaches
  // a client bundle wherever client code reads it. The version is public:
  // browser Sentry reads it for its release tag (#5262). The nonce seed must
  // not be: keep its readers out of client code.
  env: {
    [PUBLIC_WEBSITE_NONCE_SEED_ENV_VAR]: resolvePublicWebsiteNonceSeed(),
    [APP_VERSION_ENV_VAR]: version,
  },
  /**
   * Skip Next's own type check when the build is the E2E test image's (#5675).
   * Only the exact value `1` of the `Dockerfile`'s `SKIP_BUILD_TYPECHECK` build
   * argument turns it on; anything else, including unset, leaves Next's default
   * (check on), so every other build still type checks. `ignoreBuildErrors` only
   * skips the check: Next still validates `tsconfig.json`, writes `next-env.d.ts`
   * and compiles identically (`type-check.js`, "Skipping validation of types").
   * The required `Typecheck` and `Production build` jobs check the same types,
   * and `Production build` fails if its own log shows the check skipped
   * (`scripts/ci/check-build-type-checked.sh`). Keep this the ONLY place
   * `ignoreBuildErrors` is set: `next-config-skip-typecheck.test.ts` counts it.
   * `docs/E2E_PLAYWRIGHT.md`: "The test image skips Next's type check (#5675)".
   */
  ...(process.env[SKIP_BUILD_TYPECHECK_ENV_VAR] === SKIP_BUILD_TYPECHECK_ON
    ? { typescript: { ignoreBuildErrors: true } }
    : {}),
  images: {
    deviceSizes: [640, 750, 828, 1080, 1200, 1536, 1920, 2048, 3840],
  },
  output: "standalone",
  poweredByHeader: false,
  /**
   * The full-route (ISR) cache lives in memory, not on disk (#2352 slice 1).
   *
   * Read against the vendored next@16.2.12 rather than assumed, because the
   * default would not have worked here at all:
   * `FileSystemCache.getFilePath()` puts an `APP_PAGE` entry under
   * `<distDir>/server/app/…` — the SAME directory as the compiled route modules,
   * not under `.next/cache`. The production container runs with
   * `read_only: true` and a tmpfs on `/app/.next/cache` only
   * (`docker-compose.yml`), so every store would have failed with `EROFS`. It
   * would not have crashed — `IncrementalCache.set()` wraps the handler in a
   * try/catch and only warns — but it would have logged a warning on every page
   * generation while quietly caching in memory anyway, because
   * `FileSystemCache.set()` writes to its memory LRU BEFORE it consults
   * `flushToDisk`. Turning the disk half off makes the real behaviour the
   * configured one. Mounting a tmpfs over `server/app` was the alternative and is
   * not available: it would hide the compiled route modules that ship there.
   * next@16.3.8 keys a runtime store to its owning route and moves it to
   * `<distDir>/server/route-cache/…` — still on the read-only root, still not
   * under `.next/cache`, so the reasoning is unchanged
   * (`src/lib/__tests__/isr-page-cache-behaviour.test.ts` re-checks it).
   *
   * The memory store is better suited to this design in two ways beyond that:
   *  • it is bounded by an LRU rather than by free space, so the enumeration risk
   *    the planning pass raised — a crawler walking nonsense catch-all paths,
   *    each one storing a 404 entry — evicts instead of filling something up;
   *  • it is per-process and dies with the process, which is the property the
   *    per-release CSP nonce already relies on (`src/lib/release-nonce.ts`).
   *
   * `revalidatePath()`/`revalidateTag()` still clear it: the tag-expiry check in
   * `FileSystemCache.get()` runs on the entry whichever store it came from.
   */
  experimental: {
    turbopackMemoryEviction: 'full',
    turbopackSourceMaps: false,
    isrFlushToDisk: false,
  },
  /**
   * The ceiling on the in-memory cache the line above makes authoritative,
   * stated here rather than inherited from Next's 50MB default so the number is
   * reviewable next to the container's `mem_limit: 1g`. Shared with the fetch
   * cache, which is what it was sized for before this; a stored CMS page is tens
   * of kilobytes of HTML plus its RSC payload, so 64MB holds a club's whole site
   * many times over and still leaves the LRU room to evict a crawler's noise.
   */
  cacheMaxMemorySize: 64 * 1024 * 1024,
  turbopack: {
    root: process.cwd(),
  },
  /**
   * Trace the deployed-code knowledge bundle (AID-3, #2372) into
   * `.next/standalone` so it ships inside the running artifact. The bundle is
   * generated in the Docker builder by `pnpm run diagnostics:bundle` (before
   * `next build`), written to this path, and read at runtime by
   * `src/lib/diagnostics/knowledge/load.ts`. Path literal kept in lockstep with
   * `KNOWLEDGE_BUNDLE_RELATIVE_PATH`; not imported because Next's config loader
   * does not apply the tsconfig path mapping (see the rewrites note below). The
   * Dockerfile also copies `.artifacts/` into the runner as a guaranteed
   * placement; this trace is the framework-native mechanism the shipped
   * diagnostics route (#2378) keys to directly.
   */
  outputFileTracingIncludes: {
    "/**": [".artifacts/diagnostics/knowledge-bundle.json"],
  },
  /**
   * Static-asset URLs nothing serves are answered without a document (#2404).
   * The rules, why NEITHER of them may match an `/api` URL (#2405's module-state
   * parity holds on the response headers only while no rewrite runs on `/api` at
   * all), and why `_next/image` is absent are all documented in
   * `src/lib/asset-url-404.ts`.
   *
   * `afterFiles` is the only stage that works here: Next checks `public/`,
   * `_next/static` and the non-dynamic routes BEFORE it consults these rules, so
   * a real asset is served exactly as before and never reaches them, while a
   * miss is terminated before the dynamic `(website)/[...slug]` catch-all can
   * turn it into a page render. `beforeFiles` would shadow every real asset;
   * `fallback` runs after the catch-all has already claimed the URL.
   *
   * Relative import, not the `@/` alias: this file is loaded by Next's own
   * config loader, which does not apply the tsconfig path mapping.
   */
  async rewrites() {
    return {
      beforeFiles: [...buildAdminUrlRules(ADMIN_HUBS_LIVE).rewrites.beforeFiles],
      afterFiles: [...ASSET_NOT_FOUND_REWRITES],
      fallback: [],
    };
  },
  /**
   * The admin hub URLs (epic #4468, C3 #4800), generated from the hub registry
   * for the pages that have MOVED under a hub (`buildAdminUrlRules` says what
   * each state yields). While `ADMIN_HUBS_LIVE` is off, a moved page's hub URL
   * redirects (307) to its old URL, and the `beforeFiles` rewrite above serves
   * the old URL from the moved file, so the proxy, the module gate and the
   * layout guard still see the old path. Next matches these rules whatever the
   * letter case, and the guards do not, so the proxy answers a page path spelled
   * any other way with a 404 (`isInexactAdminPagePath`): admin page URLs are
   * served only at their exact spelling. Once on, the old URL redirects to the
   * hub URL and there are no rewrites. C4 (#4801) has moved the Website pages,
   * C5 (#4802) the Finance pages, C6 (#4803) the Fees & booking rules pages,
   * C7 (#4804) the Help & system pages, C8 (#4805) the Messages & email pages,
   * C9 (#4806) the Members pages, C10 (#4807) the Bookings pages, C11
   * (#4808) the Lodge pages under `/admin/lodge-ops` and C12 (#4809) the Club
   * settings pages under `/admin/settings` (part 1 the setup pages and the
   * four setup wizards; part 2 `modules`, `security`, `access-roles`,
   * `privacy-retention`, `club-time`, `club-format`, `environment`,
   * `config-transfer` and `integrations`), so those rules are live while the
   * switch stays off.
   *
   * The pages S1 (#4796) merged into others (`src/lib/admin-hubs/retired.ts`)
   * each have a redirect in both states, FIRST in the list so no moved page's
   * pattern can claim a retired URL: from the retired URL straight to where the
   * page it was merged into is served, at its tab or section, query kept. They
   * are 307s for their first release, so a rollback leaves no cached redirect
   * to a tab the old code lacks, and become 308s one release later. Next runs
   * these redirects before the proxy, so nothing is served at a retired URL.
   * `next-config-admin-hub-urls.test.ts` proves both, through Next's own
   * pipeline.
   *
   * The rewrite is `beforeFiles`, as the epic plan fixes it: it is a moved
   * page's only route at its old path, so it is applied before Next consults the
   * filesystem or any dynamic route, and an old URL can neither fall through to
   * the `(website)/[...slug]` catch-all nor be shadowed by a file left behind.
   * These are the config's only redirects and only `beforeFiles` rewrites
   * (`withSentryConfig` adds a rewrite only for a `tunnelRoute`, which is not
   * set), so no existing rule's order or behaviour changes.
   *
   * Relative imports for the same reason as the line above: the registry uses
   * relative imports only, and nothing in it reaches a `server-only` module.
   */
  async redirects() {
    return [...buildAdminUrlRules(ADMIN_HUBS_LIVE).redirects];
  },
};

// Warn at build time if Sentry is partially configured
if (process.env.SENTRY_DSN && !process.env.SENTRY_AUTH_TOKEN) {
  console.warn(
    "\x1b[33m⚠ SENTRY_DSN is set but SENTRY_AUTH_TOKEN is missing — source maps will not be uploaded. Production stack traces will be unreadable.\x1b[0m"
  );
}

export default withSentryConfig(nextConfig, {
  silent: true,
  org: process.env.SENTRY_ORG || "",
  project: process.env.SENTRY_PROJECT || "",
});
