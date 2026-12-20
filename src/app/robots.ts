import type { MetadataRoute } from "next";
import { configuredAppOrigin } from "@/config/app-origin";

// #5660: generated per request, never at build. The build has no NEXTAUTH_URL
// (the Dockerfile sets none), so a robots.txt prerendered there could name no
// sitemap, or another site's.
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  // The configured origin only (INV-SSOT-012): never the request's `Host`, and
  // never `CLUB_PUBLIC_URL`, which falls back to the safe default's address.
  // Unconfigured, crawlers still find `/sitemap.xml` by convention.
  const origin = configuredAppOrigin();

  return {
    rules: {
      userAgent: "*",
      allow: "/",
      // `/booking-requests` and `/school-bookings` must stay crawlable: their
      // token pages answer with `noindex`, which a disallowed crawler never sees.
      disallow: [
        // Private areas
        "/admin/",
        "/dashboard",
        "/bookings",
        "/profile",
        "/book",
        "/nominations",
        "/finance",
        "/lodge",
        "/chores",
        "/membership-cancellation",
        "/api/",
        // Auth flows and token-based links
        "/login",
        "/register",
        "/forgot-password",
        "/reset-password",
        "/change-password",
        "/verify-email",
        "/confirm-email-change",
      ],
    },
    ...(origin === null ? {} : { sitemap: `${origin}/sitemap.xml` }),
  };
}
