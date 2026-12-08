/**
 * A hub's landing page (C13 #4810). While the hubs switch is off, or the hub
 * is unknown, the route is not found. When the officer can open no page of
 * the hub, they are sent to a page they can open. Otherwise the page lists
 * those links, with that page's queue badge.
 */
import { notFound, redirect } from "next/navigation";
import { HubLandingView } from "@/components/admin/hub-landing-view";
import { isFullAdmin } from "@/lib/access-roles";
import { dateOnlyInstantOf } from "@/lib/club-time";
import { clubTime } from "@/lib/club-time/server";
import { ADMIN_HUBS } from "@/lib/admin-hubs";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { pageQueueBadges, visibleDestinations } from "@/lib/admin-hub-menu";
import { getAdminPendingCounts } from "@/lib/admin-pending-counts";
import {
  emptyAdminPermissionMatrix,
  FINANCE_WORKSPACE_PATH,
  getFirstAccessibleAdminHref,
} from "@/lib/admin-permissions";
import { effectiveAdminPermission } from "@/lib/effective-admin-permission";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";

export type HubKey = (typeof ADMIN_HUBS)[number]["key"];

export async function HubLandingPage({ hubKey }: { hubKey: HubKey }) {
  if (!ADMIN_HUBS_LIVE) notFound();
  const hub = ADMIN_HUBS.find((candidate) => candidate.key === hubKey);
  if (!hub) notFound();

  // During a role preview the links and badges are the previewed role's, at
  // view level, and never Full Admin's (C15 #4812).
  const effective = await effectiveAdminPermission();
  const matrix = effective?.matrix ?? emptyAdminPermissionMatrix();
  const fullAdmin =
    effective !== null && !effective.previewing && isFullAdmin(effective.input);
  const features = await loadEffectiveModuleFlags();
  const links = visibleDestinations(features, matrix, fullAdmin).filter(
    (destination) => destination.page.hub === hubKey,
  );
  // The guard and this list can still disagree when every page is module-off
  // or Full Admin only. Send the officer to a page they can open, rather than
  // a Not Found.
  if (links.length === 0) {
    redirect(
      effective
        ? (getFirstAccessibleAdminHref(effective.input) ?? "/dashboard")
        : "/dashboard",
    );
  }
  const club = await clubTime();
  const today = club.today();
  const counts = await getAdminPendingCounts({ today: dateOnlyInstantOf(today) });
  const badges = pageQueueBadges(today, counts, features, matrix);

  return (
    <HubLandingView
      label={hub.label}
      financeNote={
        hubKey === "finance"
          ? `The Finance link in the top bar opens the separate finance workspace (${FINANCE_WORKSPACE_PATH}).`
          : null
      }
      links={links.map((destination) => ({
        id: destination.page.id,
        href: destination.href,
        label: destination.page.label,
        badge: badges.get(destination.page.id) ?? null,
      }))}
    />
  );
}
