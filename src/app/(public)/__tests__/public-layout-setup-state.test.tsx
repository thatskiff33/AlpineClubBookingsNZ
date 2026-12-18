import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Sekreton ALP-934: before setup, the `(public)` group draws no club page
 * inventory.
 *
 * The setup gate (`src/proxy.ts`) deliberately leaves the sign-in, recovery and
 * token pages open before setup, so the operator can sign in and finish it.
 * This group's layout used to draw the full site chrome on them regardless: the
 * header's menu (every published page with a menu title, with its path), the
 * site banners and the footer. That is the page inventory the gate's 503 hides
 * everywhere else (#2420 F1).
 *
 * Each case renders the REAL layout and the real header, banners and footer
 * through React's server renderer, with only the data reads stubbed, so a
 * leak in what is drawn shows up in the HTML. The provider stack is stubbed,
 * so its props are captured and checked as well: they reach the browser as
 * page data even though they draw nothing.
 */

const MENU_TITLE = "Alp934MenuProbe";
const MENU_PATH = "/alp934-menu-probe";
const BANNER_TEXT = "Alp934BannerProbe";
const FOOTER_TEXT = "Alp934FooterProbe";
const CLUB_NAME = "Probe Alpine Club";

const mocks = vi.hoisted(() => ({
  theme: {
    isComplete: true,
    readFailed: false,
  },
  listWebsiteMenuPages: vi.fn(),
  getSiteFooterContent: vi.fn(),
  getCachedCurrentSiteBanners: vi.fn(),
  providerProps: [] as unknown[],
}));

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/login",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock("@/lib/club-theme-fonts", () => ({
  clubThemeFontVariableClassName: "font-vars",
}));

// The provider stack reads the club's timezone and formats; none of it is what
// this suite is about. Its props are kept: they are sent to the browser.
vi.mock("@/components/app-providers", () => ({
  AppProviders: ({
    children,
    ...props
  }: {
    children: ReactNode;
  } & Record<string, unknown>) => {
    mocks.providerProps.push(props);
    return <>{children}</>;
  },
}));

vi.mock("@/lib/public-layout-config", () => ({
  getCachedDefaultLodgeCapacity: vi.fn(async () => 40),
  getCachedCurrentSiteBanners: mocks.getCachedCurrentSiteBanners,
  getCachedWebsiteThemeRenderState: vi.fn(async () => ({
    appCss: ":root{}",
    logoUrl: null,
    logoDataUrl: null,
    ...mocks.theme,
  })),
  getCachedClubIdentity: vi.fn(async () => ({
    name: CLUB_NAME,
    shortName: "PAC",
  })),
}));

vi.mock("@/lib/page-content-html", () => ({
  listWebsiteMenuPages: mocks.listWebsiteMenuPages,
}));

vi.mock("@/lib/book-now-config", () => ({
  getBookNowVariants: vi.fn(async () => ({
    show: true,
    anonymous: { href: "/login", label: "Member booking" },
    member: { href: "/bookings/new", label: "Book Now" },
  })),
}));

vi.mock("@/lib/site-content", () => ({
  getSiteFooterContent: mocks.getSiteFooterContent,
}));

vi.mock("@/lib/club-time/server", () => ({
  clubTime: async () => ({ today: () => "2026-07-01" }),
}));

import PublicLayout from "../layout";

async function renderLayoutHtml(): Promise<string> {
  const stream = await renderToReadableStream(
    await PublicLayout({ children: <p>Sign-in form</p> }),
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  // What the provider stack would send to the browser, appended so every
  // assertion below covers it too.
  return `${html}\n${JSON.stringify(mocks.providerProps)}`;
}

describe("the (public) layout's chrome follows the setup state (ALP-934)", () => {
  beforeEach(() => {
    mocks.theme.isComplete = true;
    mocks.theme.readFailed = false;
    mocks.providerProps.length = 0;
    mocks.listWebsiteMenuPages.mockReset();
    mocks.listWebsiteMenuPages.mockResolvedValue([
      { path: MENU_PATH, menuTitle: MENU_TITLE },
    ]);
    mocks.getSiteFooterContent.mockReset();
    mocks.getSiteFooterContent.mockResolvedValue({
      blurbHtml: `<p>${FOOTER_TEXT}</p>`,
      quickLinksHtml: "",
      affiliationsHtml: "",
    });
    mocks.getCachedCurrentSiteBanners.mockReset();
    mocks.getCachedCurrentSiteBanners.mockResolvedValue([
      {
        id: "banner-1",
        message: BANNER_TEXT,
        priority: "NOTIFY",
        updatedAt: "2026-07-01T00:00:00.000Z",
      },
    ]);
  });

  // Control: a set-up site draws the full chrome exactly as before, so the
  // two cases below cannot pass because the probes never reach the HTML.
  it("draws the menu, banners and footer once setup is complete", async () => {
    const html = await renderLayoutHtml();

    expect(html).toContain("Sign-in form");
    expect(html).toContain(MENU_TITLE);
    expect(html).toContain(`href="${MENU_PATH}"`);
    expect(html).toContain(BANNER_TEXT);
    expect(html).toContain(FOOTER_TEXT);
    expect(html).toContain("Log In");
    expect(mocks.listWebsiteMenuPages).toHaveBeenCalled();
  });

  it.each([
    ["setup is incomplete", { isComplete: false, readFailed: false }],
    // Fail closed: an unreadable setup state is never taken as "set up".
    ["the setup state cannot be read", { isComplete: false, readFailed: true }],
    // Not produced by today's read (a failed read reports not complete), but
    // the layout must stay closed if that ever changes.
    ["the read failed beside a complete flag", { isComplete: true, readFailed: true }],
  ])(
    "draws the logo and club name only when %s",
    async (_label, theme) => {
      Object.assign(mocks.theme, theme);

      const html = await renderLayoutHtml();

      expect(html).toContain("Sign-in form");
      expect(html).toContain(CLUB_NAME);
      expect(html).not.toContain(MENU_TITLE);
      expect(html).not.toContain(MENU_PATH);
      expect(html).not.toContain(BANNER_TEXT);
      expect(html).not.toContain(FOOTER_TEXT);
      expect(html).not.toContain("Log In");
      expect(html).not.toContain("Member booking");
      expect(mocks.listWebsiteMenuPages).not.toHaveBeenCalled();
      expect(mocks.getCachedCurrentSiteBanners).not.toHaveBeenCalled();
      expect(mocks.getSiteFooterContent).not.toHaveBeenCalled();
    },
  );
});
