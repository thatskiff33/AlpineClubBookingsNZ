import { createContext, useContext, type PropsWithChildren } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AnalyticsRuntimeConfig } from "@/lib/analytics-settings-shared";
import { REQUEST_METHOD_HEADER } from "@/lib/internal-return-path";
import { SETUP_IN_PROGRESS_COPY } from "@/lib/setup-in-progress-screen";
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
  headers: vi.fn(),
  themeRenderState: vi.fn(),
  loadEmailMessageSettings: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
vi.mock("next/server", () => ({ connection: mocks.connection }));

vi.mock("@/lib/public-layout-config", () => ({
  getCachedWebsiteThemeRenderState: mocks.themeRenderState,
  getCachedAnalyticsRuntimeConfig: vi.fn(async (enabled: boolean) => enabled ? {
    measurementId: "G-1234567890",
    consentBannerEnabled: true,
    bannerMessage: "Club analytics consent",
    consentRevision: 1,
    privacyPolicyPath: "/privacy-policy",
  } satisfies AnalyticsRuntimeConfig : null),
  getCachedClubIdentity: vi.fn(async () => ({ name: "Test Club" })),
}));
vi.mock("@/lib/site-banners", () => ({
  getCurrentSiteBanners: vi.fn(async () => []),
}));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: vi.fn(async () => ({ analytics: true })),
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

vi.mock("@/components/analytics-consent", () => ({
  AnalyticsConsent: ({ config }: { config: AnalyticsRuntimeConfig | null }) =>
    config && <aside data-id={config.measurementId}>{config.bannerMessage}</aside>,
}));
const FormatPresent = createContext(false);
const TimePresent = createContext(false);
vi.mock("@/components/club-format-provider", () => ({ ClubFormatProvider: ({ children }: PropsWithChildren) => <FormatPresent value>{children}</FormatPresent> }));
vi.mock("@/components/club-time-provider", () => ({ ClubTimeProvider: ({ children }: PropsWithChildren) => <TimePresent value>{children}</TimePresent> }));
vi.mock("@/components/help-widget/help-widget-public", () => ({ HelpWidgetPublic: () => null }));
vi.mock("@/components/site-banners", () => ({ SiteBanners: () => "Club banners" }));
vi.mock("@/components/website-header", () => ({ WebsiteHeader: () => "Club menu" }));
vi.mock("@/components/website-footer", () => ({ WebsiteFooter: () => "Club footer" }));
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

function PageChild() {
  const formatted = useContext(FormatPresent);
  const timed = useContext(TimePresent);
  return <p>{formatted && timed ? "Page child inside both providers" : "Missing provider"}</p>;
}

function renderChrome() {
  return WebsiteChrome({ nonce: undefined, children: <PageChild /> });
}

async function expectPage(chromeVisible: boolean) {
  const html = renderToStaticMarkup(await renderChrome());
  expect(html).toContain("Page child inside both providers");
  expect(html).not.toContain(SETUP_IN_PROGRESS_COPY.eyebrow);
  for (const marker of ["Club banners", "Club menu", "Club footer", "Club analytics consent", "G-1234567890"]) {
    expect.soft(html.includes(marker), marker).toBe(chromeVisible);
  }
}

describe("WebsiteChrome on a failed theme read", () => {
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.connection.mockResolvedValue(undefined);
    mocks.headers.mockResolvedValue(new Headers());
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
    expect(mocks.headers).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each(["GET", "HEAD", "POST", "get", "UNKNOWN", null])(
    "shows failed-read chrome only for a stamped read method (stamp: %s)", async (method) => {
      mocks.themeRenderState.mockResolvedValue(themeState({ isComplete: false, readFailed: true }));
      mocks.headers.mockResolvedValue(new Headers(method ? { [REQUEST_METHOD_HEADER]: method } : {}));
      await expectPage(method === "GET" || method === "HEAD");
      expect(mocks.headers).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["throw", "reject", "lookup"])("keeps the page without club chrome when headers fail: %s", async (failure) => {
    mocks.themeRenderState.mockResolvedValue(themeState({ isComplete: false, readFailed: true }));
    const fail = () => { throw new Error("headers unavailable"); };
    if (failure === "throw") mocks.headers.mockImplementation(fail);
    if (failure === "reject") mocks.headers.mockRejectedValue(new Error("headers unavailable"));
    if (failure === "lookup") mocks.headers.mockResolvedValue({ get: fail });
    await expectPage(false);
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

      mocks.headers.mockResolvedValue(new Headers({ [REQUEST_METHOD_HEADER]: "POST" }));
      if (isComplete) await expectPage(true);
      else await renderChrome();

      expect(mocks.connection).not.toHaveBeenCalled();
      expect(mocks.headers).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );
});
