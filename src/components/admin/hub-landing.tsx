/**
 * A hub's landing page (C13 #4810). While the hubs switch is off, and when
 * this officer can open no page of the hub, the route is not found. Otherwise
 * it lists the pages they can already open, with that page's queue badge.
 */
import { notFound } from "next/navigation";
import { HubLandingView } from "@/components/admin/hub-landing-view";
import { isFullAdmin } from "@/lib/access-roles";
import { auth } from "@/lib/auth";
import { MEMBER_ACCESS_ROLE_SELECT } from "@/lib/access-role-definitions";
import { dateOnlyInstantOf } from "@/lib/club-time";
import { clubTime } from "@/lib/club-time/server";
import { ADMIN_HUBS } from "@/lib/admin-hubs";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import { pageQueueBadges, visibleDestinations } from "@/lib/admin-hub-menu";
import { getAdminPendingCounts } from "@/lib/admin-pending-counts";
import {
  emptyAdminPermissionMatrix,
  FINANCE_WORKSPACE_PATH,
  getAdminPermissionMatrix,
} from "@/lib/admin-permissions";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { prisma } from "@/lib/prisma";

export async function HubLandingPage({ hubKey }: { hubKey: string }) {
  if (!ADMIN_HUBS_LIVE) notFound();
  const hub = ADMIN_HUBS.find((candidate) => candidate.key === hubKey);
  if (!hub) notFound();

  const session = await auth();
  const member = session?.user?.id
    ? await prisma.member.findUnique({
        where: { id: session.user.id },
        select: {
          canLogin: true,
          accessRoles: { select: MEMBER_ACCESS_ROLE_SELECT },
        },
      })
    : null;
  const matrix = member
    ? getAdminPermissionMatrix(member)
    : emptyAdminPermissionMatrix();
  const fullAdmin = member ? isFullAdmin(member) : false;
  const features = await loadEffectiveModuleFlags();
  const club = await clubTime();
  const today = club.today();
  const counts = await getAdminPendingCounts({ today: dateOnlyInstantOf(today) });
  const links = visibleDestinations(features, matrix, fullAdmin).filter(
    (destination) => destination.page.hub === hubKey,
  );
  if (links.length === 0) notFound();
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
