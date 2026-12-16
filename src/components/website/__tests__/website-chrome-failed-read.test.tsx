import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A render that drew the real chrome on a FAILED theme read must never be
 * stored in Next's full route cache (Sekreton ALP-935).
 *
 * The failure this catches was measured on a production build: before setup
 * was complete, a cold-path render of an address the setup gate does not claim
 * (`/API/x.png`, which reaches the ISR catch-all) drew the real menu, footer
 * and banners because the theme read failed (#2420 F4 forbids painting the
 * holding screen on a failed read). The catch-all is full-route cached, so
 * that page went on being served for about 18 seconds after the database came
 * back.
 *
 * `connection()` is what stops it: in an ISR render it marks the render
 * dynamic (revalidate 0), and Next then refuses to store the result and
 * answers with its static 500 shell instead. So the contract pinned here is:
 * a failed read calls `connection()` and lets whatever it throws end the
 * render, rather than finishing a page Next will discard; a good read never
 * calls it, so a set-up site's cached pages are unchanged.
 */

const mocks = vi.hoisted(() => ({
  connection: vi.fn(),
  themeRenderState: vi.fn(),
  loadEmailMessageSettings: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: mocks.connection }));

vi.mock("@/lib/public-layout-config", () => ({
  getCachedWebsiteThemeRenderState: mocks.themeRenderState,
  getCachedAnalyticsRuntimeConfig: vi.fn(async () => null),
  getCachedClubIdentity: vi.fn(async () => ({ name: "Test Club" })),
}));
vi.mock("@/lib/site-banners", () => ({
  getCurrentSiteBanners: vi.fn(async () => []),
}));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: vi.fn(async () => ({ analytics: false })),
}));
vi.mock("@/lib/club-time/server", () => ({
  clubTimeZone: vi.fn(async () => "Pacific/Auckland"),
}));
vi.mock("@/lib/club-format-server", () => ({
  clubFormatValues: vi.fn(async () => ({
    currencyCode: "NZD",
    locale: "en-NZ",
  })),
}));
vi.mock("@/lib/email-message-settings", () => ({
  loadEmailMessageSettings: mocks.loadEmailMessageSettings,
}));
vi.mock("@/lib/club-theme-fonts", () => ({
  clubThemeFontVariableClassName: "font-vars",
}));

// The chrome's components are only referenced as JSX elements here, never
// rendered, so each is a stub that keeps its real dependency tree out.
vi.mock("@/components/analytics-consent", () => ({ AnalyticsConsent: () => null }));
vi.mock("@/components/club-format-provider", () => ({ ClubFormatProvider: () => null }));
vi.mock("@/components/club-time-provider", () => ({ ClubTimeProvider: () => null }));
vi.mock("@/components/help-widget/help-widget-public", () => ({ HelpWidgetPublic: () => null }));
vi.mock("@/components/site-banners", () => ({ SiteBanners: () => null }));
vi.mock("@/components/website-header", () => ({ WebsiteHeader: () => null }));
vi.mock("@/components/website-footer", () => ({ WebsiteFooter: () => null }));
vi.mock("@/components/skip-to-main-link", () => ({ SkipToMainLink: () => null }));

import { WebsiteChrome } from "@/components/website/website-chrome";

function themeState(overrides: { isComplete: boolean; readFailed: boolean }) {
  return {
    values: {},
    css: "",
    appCss: "",
    logoUrl: null,
    logoDataUrl: null,
    ...overrides,
  };
}

function renderChrome() {
  return WebsiteChrome({ nonce: undefined, children: null });
}

describe("WebsiteChrome on a failed theme read", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connection.mockResolvedValue(undefined);
    mocks.loadEmailMessageSettings.mockResolvedValue({
      contactEmail: "info@example.org",
    });
  });

  it("calls connection() so the render is never stored in the route cache", async () => {
    mocks.themeRenderState.mockResolvedValue(
      themeState({ isComplete: false, readFailed: true }),
    );

    await renderChrome();

    expect(mocks.connection).toHaveBeenCalledTimes(1);
  });

  it("lets the error connection() throws escape, rather than rendering on", async () => {
    // In an ISR render, Next's `connection()` throws after marking the render
    // dynamic. Swallowing that throw would go on rendering the real chrome for
    // a response Next then replaces with its 500 shell.
    const bailout = new Error("dynamic usage: connection");
    mocks.connection.mockRejectedValue(bailout);
    mocks.themeRenderState.mockResolvedValue(
      themeState({ isComplete: false, readFailed: true }),
    );

    await expect(renderChrome()).rejects.toBe(bailout);
  });

  it.each([
    ["complete", true],
    ["incomplete", false],
  ])(
    "does not call connection() on a good read (setup %s), so caching is unchanged",
    async (_label, isComplete) => {
      mocks.themeRenderState.mockResolvedValue(
        themeState({ isComplete, readFailed: false }),
      );

      await renderChrome();

      expect(mocks.connection).not.toHaveBeenCalled();
    },
  );
});
