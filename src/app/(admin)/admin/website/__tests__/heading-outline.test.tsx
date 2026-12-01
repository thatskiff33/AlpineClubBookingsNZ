// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSoundOutline, headingNamesAt } from "@/lib/__tests__/support/heading-outline";

/**
 * The Website hub's heading outlines in every state each screen renders
 * (#5216, `INV-PUB-006`): one h1 per screen, its cards level 2 under it, and a
 * card drawn inside another card's content one level deeper. Real pages and
 * panels; only `fetch`, the edit-access hook and the server reads are faked.
 */

const access = vi.hoisted(() => ({ canEdit: true as boolean | undefined }));

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
  useAdminAreaEditAccess: () => access.canEdit,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/admin/website",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/club-theme", () => ({ getClubThemeForAdmin: vi.fn() }));
vi.mock("@/lib/club-theme-fonts", () => ({ clubThemeFontVariableClassName: "font-vars" }));
vi.mock("@/lib/module-settings", () => ({ loadEffectiveModuleFlags: vi.fn() }));

import { MODULE_KEYS } from "@/config/modules";
import type { FeatureFlags } from "@/config/schema";
import { getClubThemeForAdmin } from "@/lib/club-theme";
import { DEFAULT_CLUB_THEME_VALUES, getContrastWarnings } from "@/lib/club-theme-schema";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import AppearanceHubPage from "../appearance/page";
import ClubIdentityAdminPage from "../appearance/identity/page";
import ImageManagerPage from "../image-manager/page";
import MountainConditionsAdminPage from "../mountain-conditions/page";
import PageContentAdminPage from "../page-content/page";
import SiteBannersAdminPage from "../site-banners/page";
import SiteContentAdminPage from "../site-content/page";
import SiteStylePage from "../site-style/page";

const ALL_ON = Object.fromEntries(MODULE_KEYS.map((key) => [key, true])) as FeatureFlags;

type State = "loading" | "loaded" | "failed";

/** Every read answers with `loaded`, hangs, or fails, by state. */
function serve(state: State, loaded: Record<string, unknown> = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (state === "loading") return new Promise<Response>(() => {});
      if (state === "failed") {
        return Response.json({ error: "The service is unavailable" }, { status: 500 });
      }
      const url = String(input);
      const key = Object.keys(loaded).find((prefix) => url.startsWith(prefix));
      return Response.json(key ? loaded[key] : {});
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  access.canEdit = true;
});

const STATES: State[] = ["loading", "loaded", "failed"];
const ACCESS = [
  ["an officer who can edit", true],
  ["a view-only officer", false],
] as const;

/** Lets every pending read settle before the outline is read. */
async function settle() {
  await vi.waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("/admin/website/appearance (the Website hub) heading outline (#5216)", () => {
  it("draws each destination card at level 2 under the hub's h1", async () => {
    vi.mocked(loadEffectiveModuleFlags).mockResolvedValue(ALL_ON);
    render(await AppearanceHubPage());
    expect(headingNamesAt(2)).toEqual(expect.arrayContaining(["Site Style", "Page Content"]));
    expectSoundOutline("Site Appearance & Content");
  });
});

describe("/admin/website/appearance/identity heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<ClubIdentityAdminPage />);
    if (state !== "loading") await settle();
    expect(headingNamesAt(2)).toEqual([
      "Club names and details",
      "Lodge details",
      "Club Contact",
      "Where members' data is held",
    ]);
    // Only the h1 may carry the page's name: the E2E smoke spec finds the page
    // by it, and Playwright matches names case-insensitively as substrings.
    expect(
      screen.getAllByRole("heading").filter((h) => /club identity/i.test(h.textContent ?? "")),
    ).toHaveLength(1);
    expectSoundOutline("Club Identity");
  });
});

describe("/admin/website/page-content heading outline (#5216)", () => {
  const PAGE = {
    id: "page-1",
    slug: "about",
    path: "/about",
    title: "About the club",
    caption: "",
    menuTitle: "About",
    headerText: "",
    contentHtml: "<p>Who we are.</p>",
    published: true,
    sortOrder: 1,
    updatedAt: "2026-06-30T00:00:00.000Z",
  };

  it.each(STATES)("%s", async (state) => {
    serve(state, { "/api/admin/page-content": { pages: [PAGE] } });
    render(<PageContentAdminPage />);
    if (state === "loaded") await screen.findByText("/about");
    else if (state === "failed") await settle();
    expect(headingNamesAt(2)).toEqual(["Editable Pages", "Public fee and policy blocks"]);
    expect(headingNamesAt(3)).toEqual(state === "loaded" ? ["About the club"] : []);
    expectSoundOutline("Page Content");
  });
});

describe("/admin/website/site-banners heading outline (#5216)", () => {
  it.each(ACCESS)("loaded, for %s", async (_who, canEdit) => {
    access.canEdit = canEdit;
    serve("loaded", { "/api/admin/site-banners": { current: [], upcoming: [], past: [] } });
    render(<SiteBannersAdminPage />);
    await screen.findByText("No current banners.");
    expect(headingNamesAt(2)).toEqual(["Current", "Upcoming", "Past"]);
    expectSoundOutline("Site Banners");
  });

  it.each(["loading", "failed"] as const)("%s", async (state) => {
    serve(state);
    render(<SiteBannersAdminPage />);
    if (state === "failed") await screen.findByText(/Failed to load site banners/);
    expectSoundOutline("Site Banners");
  });
});

describe("/admin/website/site-content heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state, { "/api/admin/site-content": { documents: [] } });
    render(<SiteContentAdminPage />);
    if (state === "loaded") await screen.findByText("Footer: club blurb");
    else if (state === "failed") await screen.findByRole("button", { name: "Retry" });
    expect(headingNamesAt(2)).toHaveLength(state === "loaded" ? 3 : 0);
    expectSoundOutline("Site Content");
  });
});

describe("/admin/website/mountain-conditions heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state);
    render(<MountainConditionsAdminPage />);
    if (state === "loaded") await screen.findByText("Raw JSON");
    else if (state === "failed") await settle();
    expect(headingNamesAt(2)).toEqual(["Whakapapa cache"]);
    expectSoundOutline("Mountain Conditions");
  });

  it("puts the cache's own cards at level 3 inside it", async () => {
    serve("loaded");
    render(<MountainConditionsAdminPage />);
    await screen.findByText("Raw JSON");
    expect(headingNamesAt(3)).toEqual(
      expect.arrayContaining(["Raw JSON", "Source & selectors"]),
    );
  });
});

describe("/admin/website/image-manager heading outline (#5216)", () => {
  it.each(STATES)("%s", async (state) => {
    serve(state, {
      "/api/admin/image-manager/directories": { directories: ["lodge"] },
      "/api/admin/image-manager/images": { images: [] },
    });
    render(<ImageManagerPage />);
    if (state === "loaded") await screen.findByText("lodge");
    else if (state === "failed") await settle();
    expect(headingNamesAt(2)).toContain("Directories");
    expectSoundOutline("Image Manager");
  });
});

describe("/admin/website/site-style heading outline (#5216)", () => {
  it.each(ACCESS)("for %s", async (_who, canEdit) => {
    access.canEdit = canEdit;
    vi.mocked(getClubThemeForAdmin).mockResolvedValue({
      ...DEFAULT_CLUB_THEME_VALUES,
      completedAt: null,
      contrastWarnings: getContrastWarnings(DEFAULT_CLUB_THEME_VALUES),
    });
    render(await SiteStylePage());
    expect(headingNamesAt(2)).toEqual(["Club Identity", "Style Setup Wizard"]);
    // The wizard's step is a section of the wizard's card, beside its previews.
    expect(headingNamesAt(3)[0]).toBe("Colours");
    expectSoundOutline("Site Style");
  });
});
