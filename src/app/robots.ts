import type { MetadataRoute } from "next";
import { configuredAppOrigin } from "@/config/app-origin";

// #5660: generated per request, never at build. The build has no NEXTAUTH_URL
// (the Dockerfile sets none), so a robots.txt prerendered there could name no
// sitemap, or another site's.
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  // The configured origin only (INV-SSOT-012): never the request's `Host`, and
  // never `CLUB_PUBLIC_URL`, which falls back to the safe default's address.
  // Unconfigured, robots.txt names no sitemap; production readiness already
  // fails in that state (`runtime-config.ts` requires a valid NEXTAUTH_URL).
  const origin = configuredAppOrigin();

  return {
    rules: {
      userAgent: "*",
      // Rules are prefix matches and the longest matching rule wins (RFC 9309),
      // so `/book`, `/lodge` and `/login` below would also disallow the public token pages
      // that merely share their first letters. Those pages answer with
      // `noindex`, which only a crawler allowed to fetch them can see, so each
      // is allowed back by a longer rule. `/school-bookings` matches no
      // disallow rule and needs none.
      allow: [
        "/",
        // Beats `/book`: the guest request form and its token links.
        "/booking-requests",
        // Beats `/lodge`: the unauthenticated QR-code maintenance report.
        "/lodge-maintenance/",
        // Beats `/login`: the emailed sign-in link's page.
        "/login/magic",
      ],
      disallow: [
        // Private areas
        "/admin/",
        "/dashboard",
        "/bookings",
        "/profile",
        "/book",
        "/nominations", // Signed-out visitors redirect to login before seeing noindex.
        "/finance",
        "/lodge",
        // `/chores` is read-only. Allow the fetch so crawlers see noindex.
        "/membership-cancellation", // Also redirects to login when signed out.
        "/api/",
        // Auth flows
        "/login",
        "/forgot-password",
        "/change-password",
        // `/reset-password`, `/verify-email`, `/confirm-email-change` and
        // `/register` are deliberately absent, and none of them changes
        // anything when fetched. The first three answer with `noindex` and
        // spend their token only when a person presses a button
        // (`INV-AUTH-017`). `/register` only redirects, so a crawler follows
        // it; its `noindex` is a backstop that a bare redirect may never send.
      ],
    },
    ...(origin === null ? {} : { sitemap: `${origin}/sitemap.xml` }),
  };
}
