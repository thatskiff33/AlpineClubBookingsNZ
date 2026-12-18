import { WebsiteHeaderBar } from "@/components/website-header-bar";
import { WebsiteNavLinks } from "@/components/website-nav-links";
import { WebsiteHeaderCtas } from "@/components/website-header-ctas";
import {
  WebsiteMobileMenu,
  type WebsiteNavLink,
} from "@/components/website-mobile-menu";
import { getBookNowVariants } from "@/lib/book-now-config";
import { getCachedClubIdentity } from "@/lib/public-layout-config";
import { listWebsiteMenuPages } from "@/lib/page-content-html";
import { buildWebsiteNavLinks } from "@/lib/website-nav";
import type { WebsiteHeaderCtaVariants } from "@/lib/website-header-ctas";

interface WebsiteHeaderProps {
  logoUrl?: string | null;
  logoDataUrl?: string | null;
}

/**
 * The public site header.
 *
 * Takes NO session (#2352 D2). It used to receive an `isAuthenticated` boolean
 * from `(website)/layout.tsx`, and that layout's `auth()` call was one of the two
 * lines that forced every public page to be rendered from scratch on every visit.
 * It is rendered by the shared chrome now
 * (`src/components/website/website-chrome.tsx`), which calls neither on a
 * healthy theme read.
 * The header now renders BOTH forms of its call-to-action pair and lets the
 * browser pick from the non-secret marker cookie — see
 * `src/lib/signed-in-hint.ts` for what that cookie is and is not.
 *
 * Everything else here is club configuration rather than visitor state, so it
 * stays on the server and is stored with the page.
 */
export async function WebsiteHeader({
  logoUrl,
  logoDataUrl,
}: WebsiteHeaderProps) {
  const [dynamicPages, clubIdentity, bookNow] = await Promise.all([
    listWebsiteMenuPages(),
    getCachedClubIdentity(),
    getBookNowVariants(),
  ]);
  const clubName = clubIdentity.name;
  const dynamicNavLinks = dynamicPages.map((page) => ({
    href: page.path,
    label: page.menuTitle.trim(),
  }));
  // Home, then the CMS-driven entries. The code owns no fixtures beyond Home;
  // Contact appears only when its page carries a menu title, like any other
  // page. See `buildWebsiteNavLinks`.
  const navLinks: WebsiteNavLink[] = buildWebsiteNavLinks(dynamicNavLinks);
  // Configurable public Book Now (E3 #1929): hidden, custom page, or the default
  // booking flow (fail-open). The authenticated dashboard CTA is out of scope.
  // #2430: the LABEL is resolved there too, from the SESSION rather than the
  // target — a signed-out visitor cannot book from this button whichever target
  // is configured, so it names its audience rather than promising a walk-in
  // booking. Since #2352 both labels are resolved together and the browser picks.
  const ctaVariants: WebsiteHeaderCtaVariants = {
    anonymous: {
      account: { href: "/login", label: "Log In" },
      bookNow: bookNow.show ? bookNow.anonymous : null,
    },
    member: {
      account: { href: "/dashboard", label: "Dashboard" },
      bookNow: bookNow.show ? bookNow.member : null,
    },
  };

  return (
    <WebsiteHeaderBar
      clubName={clubName}
      logoUrl={logoUrl}
      logoDataUrl={logoDataUrl}
    >
      {/* Desktop nav links */}
      <WebsiteNavLinks navLinks={navLinks} />

      {/* Desktop CTAs — picked in the browser (#2352 D2) */}
      <WebsiteHeaderCtas {...ctaVariants} />

      <WebsiteMobileMenu
        clubName={clubName}
        logoUrl={logoUrl}
        logoDataUrl={logoDataUrl}
        navLinks={navLinks}
        {...ctaVariants}
      />
    </WebsiteHeaderBar>
  );
}
