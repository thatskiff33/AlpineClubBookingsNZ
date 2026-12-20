import type { MetadataRoute } from "next";
import { CLUB_PUBLIC_URL } from "@/config/club-identity";

// #5660: generated per request, never at build. The build has no NEXTAUTH_URL
// (the Dockerfile sets none), so a sitemap prerendered there named the safe
// default's address instead of the club's.
export const dynamic = "force-dynamic";

export default function sitemap(): MetadataRoute.Sitemap {
  // Bootstrap layer (C6 #1985): the sitemap runs synchronously at request time
  // with no DB, so the app origin is the bootstrap `CLUB_PUBLIC_URL`: the
  // `NEXTAUTH_URL` origin, falling back to `SAFE_DEFAULT_CONFIG.publicUrl` —
  // never `config/club.json`.
  const baseUrl = CLUB_PUBLIC_URL;

  return [
    {
      url: baseUrl,
      changeFrequency: "weekly",
      priority: 1,
    },
    {
      url: `${baseUrl}/about`,
      changeFrequency: "monthly",
      priority: 0.8,
    },
    {
      url: `${baseUrl}/join`,
      changeFrequency: "monthly",
      priority: 0.8,
    },
    {
      url: `${baseUrl}/join/apply`,
      changeFrequency: "monthly",
      priority: 0.7,
    },
    {
      url: `${baseUrl}/rules`,
      changeFrequency: "monthly",
      priority: 0.7,
    },
    {
      url: `${baseUrl}/committee`,
      changeFrequency: "monthly",
      priority: 0.6,
    },
    {
      url: `${baseUrl}/contact`,
      changeFrequency: "yearly",
      priority: 0.6,
    },
    {
      url: `${baseUrl}/privacy`,
      changeFrequency: "yearly",
      priority: 0.4,
    },
    {
      url: `${baseUrl}/terms`,
      changeFrequency: "yearly",
      priority: 0.4,
    },
    {
      url: `${baseUrl}/faq`,
      changeFrequency: "yearly",
      priority: 0.4,
    },
    {
      url: `${baseUrl}/login`,
      changeFrequency: "yearly",
      priority: 0.5,
    },
  ];
}
