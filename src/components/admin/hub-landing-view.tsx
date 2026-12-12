/**
 * The hub landing's list (C13 #4810). The server page in `hub-landing.tsx`
 * decides whether it is shown; this is only the markup.
 */
import Link from "next/link";
import { hubBadgeSpokenText, type HubMenuBadge } from "@/lib/admin-hub-menu";
import { cn } from "@/lib/utils";

export function HubLandingView({
  label,
  financeNote,
  links,
}: {
  label: string;
  financeNote: string | null;
  links: readonly {
    id: string;
    href: string;
    label: string;
    badge: HubMenuBadge | null;
  }[];
}) {
  return (
    <div className="mx-auto w-full max-w-2xl p-6">
      <h1 className="text-2xl font-bold tracking-tight text-foreground">{label}</h1>
      {financeNote ? (
        <p className="mt-2 text-sm text-muted-foreground">{financeNote}</p>
      ) : null}
      <ul className="mt-6 divide-y overflow-hidden rounded-md border border-border">
        {links.map((link) => (
          <li key={link.id}>
            <Link
              href={link.href}
              className="flex items-center gap-3 px-4 py-3 text-sm font-medium text-foreground hover:bg-accent"
            >
              <span className="flex-1">{link.label}</span>
              {link.badge ? (
                <span
                  className={cn(
                    "ml-auto inline-flex h-5 min-w-[20px] items-center justify-center rounded-full px-1.5 text-xs font-semibold",
                    link.badge.danger
                      ? "bg-danger text-danger-foreground"
                      : "bg-warning text-warning-foreground",
                  )}
                >
                  <span className="sr-only">{hubBadgeSpokenText(link.badge)}</span>
                  <span aria-hidden="true">{link.badge.count > 99 ? "99+" : link.badge.count}</span>
                </span>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-sm text-muted-foreground">
        Only pages you can already open. Anything else is left off this list.
      </p>
    </div>
  );
}
