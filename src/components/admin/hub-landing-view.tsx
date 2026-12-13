/**
 * The hub landing's list (C13 #4810). The server page in `hub-landing.tsx`
 * decides whether it is shown; this is only the markup.
 */
import Link from "next/link";
import { QueueCountBadge } from "@/components/admin/queue-count-badge";
import type { QueueCount } from "@/lib/admin-queue-count";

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
    badge: QueueCount | null;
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
                <QueueCountBadge queueCount={link.badge} variant="pill" />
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
