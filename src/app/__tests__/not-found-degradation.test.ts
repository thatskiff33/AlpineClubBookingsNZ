// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The global 404 must never throw (#2356 review).
 *
 * `src/app/not-found.tsx` is the LAST boundary in the render. A throw inside it
 * escalates to the nearest error boundary and turns a 404 into a 500 — on URL
 * shapes that used to be served from a static file and so could not fail at
 * all. Since #2356 it renders per-request, which means it now performs five
 * live reads (the cached setup state, the `/404` CMS page, the embed
 * resolution for its body, the cached club identity and the club's format),
 * any of which can throw when the database is unreachable or an embed
 * reference is broken.
 *
 * `loadNotFoundContent()` wraps ALL FIVE in one `try`, not just the page
 * lookup. These cases pin that: each one fails a version of the page where the
 * guard is narrowed back to the lookup alone, or removed entirely. The control
 * case below stops the whole file from passing vacuously on a page that always
 * renders the fallback.
 */

const mocks = vi.hoisted(() => ({
  getPage: vi.fn(),
  buildBody: vi.fn(),
  clubIdentity: vi.fn(),
  setupState: vi.fn(),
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
  getCachedWebsiteThemeRenderState: mocks.setupState,
}));
vi.mock("@/lib/auth-redirect", () => ({
  buildBookingLoginPath: () => "/login",
}));
vi.mock("@/components/website/embedded-page-content-parts", () => ({
  EmbeddedPageContentParts: () => null,
}));

import NotFoundPage from "@/app/not-found";
import { NOT_FOUND_FALLBACK_COPY } from "@/lib/not-found-fallback-copy";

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

/** The hardcoded fallback branch, which needs no database at all. */
async function expectHardcodedFallback() {
  render(await NotFoundPage());
  expect(screen.getByText("404")).toBeTruthy();
  expect(screen.getByText(NOT_FOUND_FALLBACK_COPY.heading)).toBeTruthy();
  // ...and specifically NOT the database-backed branch.
  expect(screen.queryByText("We could not find that page")).toBeNull();
}

describe("global 404 degrades instead of throwing", () => {
  beforeEach(() => {
    mocks.getPage.mockResolvedValue(page);
    mocks.buildBody.mockResolvedValue([]);
    mocks.clubIdentity.mockResolvedValue(clubIdentity);
    mocks.setupState.mockResolvedValue({ isComplete: true });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders the CMS 404 when every read succeeds (control)", async () => {
    render(await NotFoundPage());
    expect(screen.getByText("We could not find that page")).toBeTruthy();
    expect(screen.queryByText(NOT_FOUND_FALLBACK_COPY.heading)).toBeNull();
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

/**
 * Pre-setup, the club's `/404` page must not be read at all (Sekreton
 * ALP-931). An asset-shaped address the setup gate declines to claim is
 * rendered by the app, which draws the holding screen, but this file still
 * ran and its output rode along in the response's page data. Each case fails
 * on a version of the page that reads the `/404` row before checking setup.
 */
describe("global 404 before setup is complete", () => {
  beforeEach(() => {
    mocks.getPage.mockResolvedValue(page);
    mocks.buildBody.mockResolvedValue([]);
    mocks.clubIdentity.mockResolvedValue(clubIdentity);
    mocks.setupState.mockResolvedValue({ isComplete: false });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("draws the hard-coded fallback, not the club's /404 page", async () => {
    await expectHardcodedFallback();
  });

  it("does not read the /404 page or anything it embeds", async () => {
    render(await NotFoundPage());
    expect(mocks.getPage).not.toHaveBeenCalled();
    expect(mocks.buildBody).not.toHaveBeenCalled();
    expect(mocks.clubIdentity).not.toHaveBeenCalled();
  });

  it("falls back when the setup-state read throws", async () => {
    // Inside the same guard as every other read: a failure must degrade to
    // the fallback, never turn the 404 into a 500 or show the club's page.
    mocks.setupState.mockRejectedValue(new Error("database unreachable"));
    await expectHardcodedFallback();
  });

  it("falls back, reading no /404 page, when the setup-state read failed", async () => {
    // The real `getWebsiteThemeRenderState()` never throws: a database that
    // did not answer comes back as `isComplete: false, readFailed: true`, and
    // the cache keeps that answer for its 15 seconds. That must fail closed.
    // The public chrome draws the real site on `readFailed`, so a guard copied
    // from it (`!isComplete && !readFailed`) would read and send the page.
    mocks.setupState.mockResolvedValue({ isComplete: false, readFailed: true });
    await expectHardcodedFallback();
    expect(mocks.getPage).not.toHaveBeenCalled();
  });
});
