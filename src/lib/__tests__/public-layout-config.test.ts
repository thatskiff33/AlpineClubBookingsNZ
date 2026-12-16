import { beforeEach, describe, expect, it, vi } from "vitest";

// A stand-in for `unstable_cache` with the one property these tests rely on:
// a loader's returned value is stored and served again, and a loader that
// throws stores nothing (ALP-933). It has no TTL; nothing here needs one.
const cacheStore = vi.hoisted(() => new Map<string, unknown>());

const mocks = vi.hoisted(() => ({
  revalidateTag: vi.fn(),
  unstableCache: vi.fn(
    (loader: (...args: unknown[]) => Promise<unknown>, keyParts: string[]) =>
      async (...args: unknown[]) => {
        const key = JSON.stringify([keyParts, args]);
        if (cacheStore.has(key)) return cacheStore.get(key);
        const value = await loader(...args);
        cacheStore.set(key, value);
        return value;
      },
  ),
  capacity: vi.fn(async () => 20),
  modules: vi.fn(async () => ({ analytics: true })),
  banners: vi.fn(async () => []),
  theme: vi.fn(async (): Promise<Record<string, unknown>> => ({
    appCss: "",
    isComplete: true,
    readFailed: false,
  })),
  clubIdentity: vi.fn(async () => ({ name: "Test Club" })),
  analyticsConfig: vi.fn(async () => null),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidateTag: mocks.revalidateTag,
  unstable_cache: mocks.unstableCache,
}));
vi.mock("@/lib/lodge-capacity", () => ({
  getDefaultLodgeCapacity: mocks.capacity,
}));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: mocks.modules,
}));
vi.mock("@/lib/site-banners", () => ({
  getCurrentSiteBanners: mocks.banners,
}));
vi.mock("@/lib/club-theme", () => ({
  getWebsiteThemeRenderState: mocks.theme,
}));
vi.mock("@/lib/club-identity-settings", () => ({
  getClubIdentity: mocks.clubIdentity,
}));
vi.mock("@/lib/analytics-settings", () => ({
  resolveAnalyticsRuntimeConfig: mocks.analyticsConfig,
}));

import {
  getCachedAnalyticsRuntimeConfig,
  getCachedCurrentSiteBanners,
  getCachedDefaultLodgeCapacity,
  getCachedEffectiveModuleFlags,
  getCachedWebsiteThemeRenderState,
} from "@/lib/public-layout-config";
import {
  invalidatePublicLayoutConfig,
  PUBLIC_LAYOUT_CACHE_TAGS,
} from "@/lib/public-layout-cache";

describe("public layout config cache", () => {
  beforeEach(() => {
    mocks.revalidateTag.mockClear();
    cacheStore.clear();
  });

  it("uses independent short-lived tagged caches for non-security config", async () => {
    // Vitest 5 clears mock histories before each test, including calls made
    // while statically imported modules were evaluated during collection.
    vi.resetModules();
    await import("@/lib/public-layout-config");
    expect(mocks.unstableCache.mock.calls).toEqual([
      [mocks.capacity, ["public-layout-default-lodge-capacity"], {
        tags: [PUBLIC_LAYOUT_CACHE_TAGS.capacity], revalidate: 15,
      }],
      [mocks.modules, ["public-layout-module-flags"], {
        tags: [PUBLIC_LAYOUT_CACHE_TAGS.modules], revalidate: 15,
      }],
      [mocks.banners, ["public-layout-site-banners"], {
        tags: [PUBLIC_LAYOUT_CACHE_TAGS.banners], revalidate: 15,
      }],
      // The theme loader is wrapped so a failed read is never stored (ALP-933);
      // the tests below pin what the wrapper does.
      [expect.any(Function), ["public-layout-theme"], {
        tags: [PUBLIC_LAYOUT_CACHE_TAGS.theme], revalidate: 15,
      }],
      [mocks.clubIdentity, ["public-layout-club-identity"], {
        tags: [PUBLIC_LAYOUT_CACHE_TAGS.identity], revalidate: 15,
      }],
      // #2573: the club's Google Analytics runtime configuration joins the same
      // shape — its own key, its own tag, the same short TTL — so an admin save
      // takes effect promptly instead of at the next TTL lapse.
      [mocks.analyticsConfig, ["public-layout-analytics-config"], {
        tags: [PUBLIC_LAYOUT_CACHE_TAGS.analytics], revalidate: 15,
      }],
    ]);
  });

  it("delegates cached reads to their existing sources of truth", async () => {
    await Promise.all([
      getCachedDefaultLodgeCapacity(),
      getCachedEffectiveModuleFlags(),
      getCachedCurrentSiteBanners(),
      getCachedWebsiteThemeRenderState(),
    ]);
    expect(mocks.capacity).toHaveBeenCalledOnce();
    expect(mocks.modules).toHaveBeenCalledOnce();
    expect(mocks.banners).toHaveBeenCalledOnce();
    expect(mocks.theme).toHaveBeenCalledOnce();
  });

  // ALP-933. `getWebsiteThemeRenderState()` never throws: a failed read comes
  // back as `{ isComplete: false, readFailed: true }`. Stored like a value, that
  // answer outlived the outage by the whole cache life, and on a club whose setup
  // is not finished the public chrome draws the real menu and footer on a failed
  // read (it may not claim "setup in progress" without a positive answer). So a
  // failed read is handed to its caller but never stored.
  describe("website theme render state", () => {
    const failed = { appCss: "", isComplete: false, readFailed: true };
    const preSetup = { appCss: "", isComplete: false, readFailed: false };

    // Drops answers a failing test left queued, so each test reads only its own.
    beforeEach(() => {
      mocks.theme.mockReset();
    });

    it("does not serve a failed read once the database answers again", async () => {
      mocks.theme.mockResolvedValueOnce(failed).mockResolvedValueOnce(preSetup);
      await getCachedWebsiteThemeRenderState();
      await expect(getCachedWebsiteThemeRenderState()).resolves.toEqual(preSetup);
    });

    it("returns a failed read to the caller without throwing", async () => {
      mocks.theme.mockResolvedValueOnce(failed);
      await expect(getCachedWebsiteThemeRenderState()).resolves.toEqual(failed);
    });

    it("keeps serving a good read without asking the database again", async () => {
      mocks.theme.mockResolvedValueOnce(preSetup);
      await getCachedWebsiteThemeRenderState();
      await expect(getCachedWebsiteThemeRenderState()).resolves.toEqual(preSetup);
      expect(mocks.theme).toHaveBeenCalledOnce();
    });

    it("lets any other error through", async () => {
      mocks.theme.mockRejectedValueOnce(new Error("boom"));
      await expect(getCachedWebsiteThemeRenderState()).rejects.toThrow("boom");
    });
  });

  // The module flag is the cache KEY as well as an argument (#2573): a club with
  // the analytics module off must never be served an entry built while it was on.
  it("passes the module flag through to the analytics resolver", async () => {
    mocks.analyticsConfig.mockClear();
    await getCachedAnalyticsRuntimeConfig(false);
    await getCachedAnalyticsRuntimeConfig(true);
    expect(mocks.analyticsConfig.mock.calls).toEqual([[false], [true]]);
  });

  it("invalidates every requested tag with stale-while-revalidate semantics", () => {
    invalidatePublicLayoutConfig(
      PUBLIC_LAYOUT_CACHE_TAGS.modules,
      PUBLIC_LAYOUT_CACHE_TAGS.banners,
      PUBLIC_LAYOUT_CACHE_TAGS.theme,
    );
    expect(mocks.revalidateTag.mock.calls).toEqual([
      [PUBLIC_LAYOUT_CACHE_TAGS.modules, "max"],
      [PUBLIC_LAYOUT_CACHE_TAGS.banners, "max"],
      [PUBLIC_LAYOUT_CACHE_TAGS.theme, "max"],
    ]);
  });

  // There is no capacity-specific invalidation any more (#2352 slice-1 review).
  // A capacity write has to clear the STORED public pages, not just the tag —
  // `{{lodge-capacity}}` is resolved from uncached reads, so the page's ISR entry
  // carries no capacity tag for `revalidateTag` to expire. The nine writers now call
  // `revalidatePublicSite()`, which is pinned by
  // public-content-invalidation-contract.test.ts.
  it("still exposes the tag itself for the shared helper to clear", () => {
    invalidatePublicLayoutConfig(PUBLIC_LAYOUT_CACHE_TAGS.capacity);
    expect(mocks.revalidateTag).toHaveBeenCalledWith(
      PUBLIC_LAYOUT_CACHE_TAGS.capacity,
      "max",
    );
  });
});
