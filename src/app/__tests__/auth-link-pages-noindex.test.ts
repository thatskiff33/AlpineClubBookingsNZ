import type { Metadata } from "next";
import { describe, expect, it } from "vitest";

/**
 * The emailed auth links carry a single-use token in their query
 * (`/reset-password?token=…`), and `/register` is an old address that only
 * redirects. None may be listed by a search engine, so each says `noindex`
 * (ALP-1038).
 *
 * `robots.test.ts` checks the other half from the source: that robots.txt lets
 * a crawler fetch each page that says `noindex`, or records why it must not.
 * That census finds a page by its `index: false`, so it cannot notice one that
 * stops saying it. This table can.
 */
const AUTH_LINK_PAGES: Array<[route: string, load: () => Promise<{ metadata?: Metadata }>]> = [
  ["/reset-password", () => import("../(public)/reset-password/layout")],
  ["/verify-email", () => import("../(public)/verify-email/layout")],
  ["/confirm-email-change", () => import("../(public)/confirm-email-change/layout")],
  ["/register", () => import("../(public)/register/page")],
];

describe("auth link pages stay out of search engines", () => {
  it.each(AUTH_LINK_PAGES)("%s says noindex", async (_route, load) => {
    const { metadata } = await load();
    expect(metadata?.robots).toEqual({ index: false, follow: false });
  });
});
