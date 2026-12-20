import type { Metadata } from "next";
import { describe, expect, it, vi } from "vitest";
import { TOKEN_LINK_PATHS } from "@/lib/email-token-links";

// Only the pages' static metadata is read; none of them is rendered.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

/**
 * Emailed token links (`TOKEN_LINK_PATHS` in `src/lib/email-token-links.ts`)
 * must not be listed by a search engine, so each page says `noindex`
 * (ALP-1038). `/register` carries no token: it is an old address that only
 * redirects, and says `noindex` as a backstop that a bare redirect may never
 * send.
 *
 * `robots.test.ts` checks the other half from the source: that robots.txt lets
 * a crawler fetch each page that says `noindex`, or records why it must not.
 * That census finds a page by its `index: false`, so it cannot notice one that
 * stops saying it. This table can.
 */
type Load = () => Promise<{ metadata?: Metadata }>;

/** Keyed by the `TOKEN_LINK_PATHS` entry, or the route for a page that is not one. */
const NOINDEX_PAGES: Record<string, Load> = {
  "/reset-password": () => import("../(public)/reset-password/layout"),
  "/verify-email": () => import("../(public)/verify-email/layout"),
  "/confirm-email-change": () => import("../(public)/confirm-email-change/layout"),
  "/register": () => import("../(public)/register/page"),
  "/booking-requests/verify/": () => import("../(website-dynamic)/booking-requests/verify/[token]/page"),
  "/booking-requests/respond/": () => import("../(website-dynamic)/booking-requests/respond/[token]/page"),
  "/school-bookings/confirm/": () => import("../(website-dynamic)/school-bookings/confirm/[token]/page"),
  "/join/verify/": () => import("../(website-dynamic)/join/verify/[token]/page"),
};

/**
 * Token link paths that do not say `noindex` yet. Sekreton ALP-1042 settles
 * each one; it comes off this list when its page joins `NOINDEX_PAGES`. A new
 * emailed token route fails below until someone puts it in one or the other.
 */
const PENDING_ALP_1042: Record<string, string> = {
  "/pay/": "payment page",
  "/family-invite/": "partner invite claim page",
  "/chores/": "chore roster page",
  "/membership-cancellation/": "cancellation confirmation page",
  "/nominations/": "nomination review page",
  "/login/magic": "signs the member in on load, so it stays disallowed",
  "/api/booking-calendar/": "an .ics file, not a page; behind Disallow: /api/",
};

describe("token link pages stay out of search engines", () => {
  it.each(Object.entries(NOINDEX_PAGES))("%s says noindex", async (_route, load) => {
    const { metadata } = await load();
    expect(metadata?.robots).toEqual({ index: false, follow: false });
  }, 30_000); // a page module is slow to import cold

  it.each([...TOKEN_LINK_PATHS])("%s is held to noindex, or pending ALP-1042", (path) => {
    const covered = Object.hasOwn(NOINDEX_PAGES, path);
    const pending = Object.hasOwn(PENDING_ALP_1042, path);
    // Exactly one: a path on both lists means a stale pending entry.
    expect({ covered, pending }).toSatisfy(
      (where: { covered: boolean; pending: boolean }) => where.covered !== where.pending,
    );
  });

  it("names no pending path that is not a token link path", () => {
    expect(Object.keys(PENDING_ALP_1042).filter((path) => !TOKEN_LINK_PATHS.includes(path))).toEqual([]);
  });
});
