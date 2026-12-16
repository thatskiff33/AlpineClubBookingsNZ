import "server-only";

import { unstable_cache } from "next/cache";
import { resolveAnalyticsRuntimeConfig } from "@/lib/analytics-settings";
import { getClubIdentity } from "@/lib/club-identity-settings";
import { getWebsiteThemeRenderState } from "@/lib/club-theme";
import { getDefaultLodgeCapacity } from "@/lib/lodge-capacity";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { getCurrentSiteBanners } from "@/lib/site-banners";
import { PUBLIC_LAYOUT_CACHE_TAGS } from "@/lib/public-layout-cache";

const SHORT_CONFIG_TTL_SECONDS = 15;

export const getCachedDefaultLodgeCapacity = unstable_cache(
  getDefaultLodgeCapacity,
  ["public-layout-default-lodge-capacity"],
  {
    tags: [PUBLIC_LAYOUT_CACHE_TAGS.capacity],
    revalidate: SHORT_CONFIG_TTL_SECONDS,
  },
);

export const getCachedEffectiveModuleFlags = unstable_cache(
  loadEffectiveModuleFlags,
  ["public-layout-module-flags"],
  {
    tags: [PUBLIC_LAYOUT_CACHE_TAGS.modules],
    revalidate: SHORT_CONFIG_TTL_SECONDS,
  },
);

export const getCachedCurrentSiteBanners = unstable_cache(
  getCurrentSiteBanners,
  ["public-layout-site-banners"],
  {
    tags: [PUBLIC_LAYOUT_CACHE_TAGS.banners],
    revalidate: SHORT_CONFIG_TTL_SECONDS,
  },
);

type WebsiteThemeRenderState = Awaited<
  ReturnType<typeof getWebsiteThemeRenderState>
>;

/**
 * Carries a failed theme read out of the cached loader below. `unstable_cache`
 * stores whatever its loader returns and nothing when the loader throws, so
 * throwing is the only way to hand a failed read back without storing it.
 */
class ThemeReadFailedError extends Error {
  // Private, so the stylesheets it carries stay out of the error Next logs
  // when a stale entry's background refresh fails.
  readonly #state: WebsiteThemeRenderState;

  constructor(state: WebsiteThemeRenderState) {
    super("Website theme read failed");
    this.name = "ThemeReadFailedError";
    this.#state = state;
  }

  get state(): WebsiteThemeRenderState {
    return this.#state;
  }
}

const loadWebsiteThemeRenderState = unstable_cache(
  async () => {
    const state = await getWebsiteThemeRenderState();
    if (state.readFailed) throw new ThemeReadFailedError(state);
    return state;
  },
  ["public-layout-theme"],
  {
    tags: [PUBLIC_LAYOUT_CACHE_TAGS.theme],
    revalidate: SHORT_CONFIG_TTL_SECONDS,
  },
);

/**
 * The club's theme for the public chrome, cached for 15 seconds — except a
 * failed read, which is returned to this caller and never stored (ALP-933).
 *
 * `getWebsiteThemeRenderState()` never throws: a failed read comes back as
 * `{ isComplete: false, readFailed: true }`. Stored like a value, that answer
 * outlived the outage by the whole cache life, and `WebsiteChrome` draws the
 * real site on a failed read (#2420 F4) — on a club whose setup is unfinished,
 * its menu, footer and banners on every response the setup gate does not claim.
 * Not storing it means a stale good entry keeps being served while its refresh
 * fails, and the first good read after the outage is the one that is stored.
 */
export async function getCachedWebsiteThemeRenderState(): Promise<WebsiteThemeRenderState> {
  try {
    return await loadWebsiteThemeRenderState();
  } catch (error) {
    if (error instanceof ThemeReadFailedError) return error.state;
    throw error;
  }
}

// DB-first club identity (E3 #1929): tagged cache for layout/header/server
// consumption. Invalidated (identity tag) on the club-identity admin PUT, the
// lodge write routes (default lodge name feeds the identity), and config
// transfer apply.
export const getCachedClubIdentity = unstable_cache(
  getClubIdentity,
  ["public-layout-club-identity"],
  {
    tags: [PUBLIC_LAYOUT_CACHE_TAGS.identity],
    revalidate: SHORT_CONFIG_TTL_SECONDS,
  },
);

/**
 * The club's Google Analytics runtime configuration, or `null` for no analytics
 * (#2573). Cached and tagged like every other layout read, so an admin save takes
 * effect promptly instead of at the next TTL lapse.
 *
 * `moduleEnabled` is the cache KEY as well as an argument: a module-off club must
 * never be served a cache entry built while the module was on. `unstable_cache`
 * includes the arguments in the key, so the two states cannot share an entry.
 *
 * The resolver never throws — a database failure resolves to `null` and is logged —
 * so this cannot make the public layout fail. That is the fail-closed requirement of
 * owner decision section 8: no analytics, and the site renders normally.
 *
 * The entry also carries whether the canonical privacy policy is published, which the
 * banner needs in order to link it. Publishing or unpublishing that page clears the
 * STORED public pages (`revalidatePublicSite()`) but not this tag, so the link can lag
 * a publish by up to the 15-second TTL. Accepted rather than fixed by widening the
 * page-content writers' tag set: the consequence is a link appearing seconds late,
 * and the alternative couples every page-content write to the analytics cache.
 */
export const getCachedAnalyticsRuntimeConfig = unstable_cache(
  resolveAnalyticsRuntimeConfig,
  ["public-layout-analytics-config"],
  {
    tags: [PUBLIC_LAYOUT_CACHE_TAGS.analytics],
    revalidate: SHORT_CONFIG_TTL_SECONDS,
  },
);
