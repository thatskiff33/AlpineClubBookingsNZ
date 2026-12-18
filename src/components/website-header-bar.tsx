import Link from "next/link";
import type { ReactNode } from "react";
import { WebsiteLogo } from "@/components/website-logo";

interface WebsiteHeaderBarProps {
  clubName: string;
  logoUrl?: string | null;
  logoDataUrl?: string | null;
  /** What sits right of the logo: the menu and calls to action, or nothing. */
  children?: ReactNode;
}

/**
 * The public header's bar and branding, shared by the full site header
 * (`website-header.tsx`) and the pre-setup one (`pre-setup-header.tsx`), so
 * the two cannot drift apart in look (Sekreton ALP-934).
 *
 * Reads nothing itself: what the bar carries beyond the logo is the caller's
 * decision, and the pre-setup header's whole point is that it carries nothing.
 */
export function WebsiteHeaderBar({
  clubName,
  logoUrl,
  logoDataUrl,
  children,
}: WebsiteHeaderBarProps) {
  return (
    <header className="sticky top-0 z-50 w-full border-b border-brand-gold/15 bg-brand-charcoal/95 text-brand-snow shadow-[0_16px_40px_-28px_rgba(47,47,43,0.9)] backdrop-blur">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
        {/* Branding */}
        <Link
          href="/"
          className="flex items-center gap-2 font-bold text-brand-snow transition-opacity hover:opacity-85"
        >
          <WebsiteLogo
            label={clubName}
            logoUrl={logoUrl}
            logoDataUrl={logoDataUrl}
            className="max-h-10 max-w-40"
            textClassName="max-w-48 text-brand-snow"
          />
        </Link>
        {children}
      </div>
    </header>
  );
}
