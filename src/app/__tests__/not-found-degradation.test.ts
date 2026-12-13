// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The global 404 must never throw (#2356 review).
 *
 * `src/app/not-found.tsx` is the LAST boundary in the render. A throw inside it
 * escalates to the nearest error boundary and turns a 404 into a 500 — on URL
 * shapes that used to be served from a static file and so could not fail at
 * all. Since #2356 it renders per-request, which means it now performs three
 * live reads (the `/404` CMS page, the embed resolution for its body, and the
 * cached club identity), any of which can throw when the database is
 * unreachable or an embed reference is broken.
 *
 * `loadNotFoundContent()` wraps ALL THREE in one `try`, not just the page
 * lookup. These cases pin that: each one fails a version of the page where the
 * guard is narrowed back to the lookup alone, or removed entirely. The control
 * case below stops the whole file from passing vacuously on a page that always
 * renders the fallback.
 */

const mocks = vi.hoisted(() => ({
  getPage: vi.fn(),
  buildBody: vi.fn(),
  clubIdentity: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// Shared factory mirrors the real published filter (#2440).
vi.mock("@/lib/page-content-html", async () => {
  const { pageContentHtmlModuleMock } = await import(
    "@/lib/__tests__/helpers/page-content-html-mock"
  );
  return pageContentHtmlModuleMock(mocks.getPage, {
    pageContentHtmlToPlainText: () => "",
  });
});
vi.mock("@/lib/page-content-embeds", () => ({
  buildEmbeddedBody: mocks.buildBody,
}));
vi.mock("@/lib/public-layout-config", () => ({
  getCachedClubIdentity: mocks.clubIdentity,
}));
vi.mock("@/lib/auth-redirect", () => ({
  buildBookingLoginPath: () => "/login",
}));
// A marker element, so a case can see where the embedded body is drawn.
vi.mock("@/components/website/embedded-page-content-parts", async () => {
  const { createElement } = await import("react");
  return {
    EmbeddedPageContentParts: () =>
      createElement("div", { "data-testid": "embedded-parts" }),
  };
});

import NotFoundPage from "@/app/not-found";

const page = {
  id: "page-1",
  slug: "404",
  caption: "Lost",
  menuTitle: "404",
  title: "We could not find that page",
  headerText: "<p>Header</p>",
  path: "/404",
  sortOrder: 1,
  contentHtml: "{{photo-gallery}}",
  published: true,
};

const clubIdentity = {
  name: "Club Name",
  socialLinks: {},
  publicUrl: "https://club.example.org",
};

/**
 * Each branch draws the page's one main landmark around EVERYTHING it draws
 * (Sekreton ALP-914): nothing above this boundary draws a `<main>`. The page
 * renders one element, that element is the `<main>`, and the heading and the
 * two links are inside it.
 */
function expectOneMainAroundThePage(container: HTMLElement) {
  expect(container.children).toHaveLength(1);
  const main = container.firstElementChild as HTMLElement;
  expect(main.tagName).toBe("MAIN");
  expect(document.querySelectorAll("main")).toHaveLength(1);
  expect(document.querySelectorAll("h1")).toHaveLength(1);
  expect(main.querySelector("h1")).not.toBeNull();
  expect(main.querySelectorAll("a")).toHaveLength(2);
}

/** The hardcoded fallback branch, which needs no database at all. */
async function expectHardcodedFallback() {
  const { container } = render(await NotFoundPage());
  expect(screen.getByText("404")).toBeTruthy();
  expect(screen.getByText("Page Not Found")).toBeTruthy();
  // ...and specifically NOT the database-backed branch.
  expect(screen.queryByText("We could not find that page")).toBeNull();
  expectOneMainAroundThePage(container);
}

describe("global 404 degrades instead of throwing", () => {
  beforeEach(() => {
    mocks.getPage.mockResolvedValue(page);
    mocks.buildBody.mockResolvedValue([]);
    mocks.clubIdentity.mockResolvedValue(clubIdentity);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders the CMS 404 when every read succeeds (control)", async () => {
    const { container } = render(await NotFoundPage());
    expect(screen.getByText("We could not find that page")).toBeTruthy();
    expect(screen.queryByText("Page Not Found")).toBeNull();
    expectOneMainAroundThePage(container);
  });

  it("draws the club page's embedded body inside the main landmark", async () => {
    // A non-empty body, so the format provider and the embedded parts are drawn.
    mocks.buildBody.mockResolvedValue([{ type: "html", value: "<p>Body</p>" }]);
    const { container } = render(await NotFoundPage());
    expectOneMainAroundThePage(container);
    expect(
      container.querySelector("main")?.contains(screen.getByTestId("embedded-parts")),
    ).toBe(true);
  });

  it("falls back when the /404 page lookup throws", async () => {
    mocks.getPage.mockRejectedValue(new Error("database unreachable"));
    await expectHardcodedFallback();
  });

  it("falls back when embed resolution throws", async () => {
    // Guarded only because the `try` wraps `buildEmbeddedBody()` too: a broken
    // gallery/form/calendar reference inside the admin-authored /404 body must
    // not turn the 404 into a 500.
    mocks.buildBody.mockRejectedValue(new Error("embed target missing"));
    await expectHardcodedFallback();
  });

  it("falls back when the club identity read throws", async () => {
    // Guarded only because the `try` wraps `getCachedClubIdentity()` too.
    mocks.clubIdentity.mockRejectedValue(new Error("config read failed"));
    await expectHardcodedFallback();
  });

  it("falls back when there is no /404 page record", async () => {
    mocks.getPage.mockResolvedValue(null);
    await expectHardcodedFallback();
  });
});
