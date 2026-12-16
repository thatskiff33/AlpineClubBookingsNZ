import { WebsiteHeaderBar } from "@/components/website-header-bar";
import { getCachedClubIdentity } from "@/lib/public-layout-config";

interface PreSetupHeaderProps {
  logoUrl?: string | null;
  logoDataUrl?: string | null;
}

/**
 * The header the `(public)` pages draw until setup is complete, or while the
 * setup state cannot be read (Sekreton ALP-934): the logo and club name only.
 *
 * The setup gate (`src/proxy.ts`) leaves the sign-in, recovery and token pages
 * open before setup so the operator can sign in and finish it. The full
 * `WebsiteHeader` lists every published page with a menu title, with its path
 * (`listWebsiteMenuPages()`), which is the page inventory the gate's 503 hides
 * everywhere else (#2420 F1). So this header reads no page content at all: no
 * menu, and no Book Now, Log In or Dashboard links.
 */
export async function PreSetupHeader({
  logoUrl,
  logoDataUrl,
}: PreSetupHeaderProps) {
  const clubIdentity = await getCachedClubIdentity();

  return (
    <WebsiteHeaderBar
      clubName={clubIdentity.name}
      logoUrl={logoUrl}
      logoDataUrl={logoDataUrl}
    />
  );
}
