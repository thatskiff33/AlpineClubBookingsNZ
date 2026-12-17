import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

/**
 * A render that drew the real chrome on a FAILED theme read must never be
 * stored in Next's full route cache (Sekreton ALP-935). Before the fix, a
 * cold-path render of `/API/x.png` before setup drew the real menu, footer and
 * banners and the ISR catch-all served that page for about 18 seconds after
 * the database came back. How Next handles the `connection()` call on each
 * route is stated once, in docs/SECURITY-ATTACK-SURFACE.md (Pre-Setup Gate).
 *
 * Pinned here: a failed read logs one line naming the cause, calls
 * `connection()` and lets whatever it throws end the render; a good read does
 * neither, so a set-up site's cached pages are unchanged.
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
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.connection.mockResolvedValue(undefined);
    mocks.loadEmailMessageSettings.mockResolvedValue({
      contactEmail: "info@example.org",
    });
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it("calls connection() so the render is never stored in the route cache", async () => {
    mocks.themeRenderState.mockResolvedValue(
      themeState({ isComplete: false, readFailed: true }),
    );

    await renderChrome();

    expect(mocks.connection).toHaveBeenCalledTimes(1);
    // One line naming the cause, because Next's report of this render does not.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "[ALP-935] website theme read failed; render not cached",
    );
  });

  it("lets the error connection() throws escape, rather than rendering on", async () => {
    // In an ISR render, Next's `connection()` throws a dynamic-usage error,
    // which ends the render as an error result. Swallowing it would go on
    // rendering the real chrome for a response Next then discards.
    const bailout = Object.assign(new Error("Dynamic server usage: connection"), {
      digest: "DYNAMIC_SERVER_USAGE",
    });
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
      expect(warn).not.toHaveBeenCalled();
    },
  );
});
