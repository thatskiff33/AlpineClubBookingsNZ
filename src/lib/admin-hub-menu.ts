/**
 * The hub menu (C13 #4810).
 *
 * One filter for the sidebar, the command palette's landing entries and each
 * hub's landing page: a menu destination the officer can open, whose module is
 * on, and that is hidden from anyone but a Full Admin when the page says so.
 * The role cookie is never read here. This file is not imported from
 * `next.config.ts` or the hub registry.
 */
import { isFeatureHrefVisible } from "@/config/feature-routes";
import type { FeatureFlags } from "@/config/schema";
import type { CalendarDate } from "@/lib/club-time";
import {
  ADMIN_HUBS,
  ADMIN_MENU_DESTINATIONS,
  ADMIN_PAGES,
  getAdminPage,
  type AdminMenuDestination,
} from "@/lib/admin-hubs";
import { hubRoot, isHubRootLanding, type AdminHubPage } from "@/lib/admin-hubs/define";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import {
  canOpenAdminPathWithMatrix,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import {
  ADMIN_WORK_QUEUES,
  adminWorkQueueCount,
  isAdminWorkQueueUnavailable,
  isAdminWorkQueueVisible,
  type AdminPendingCounts,
  type AdminWorkQueue,
} from "@/lib/admin-work-queues";

export function visibleDestinations(
  features: FeatureFlags,
  matrix: AdminPermissionMatrix | undefined,
  isFullAdmin: boolean | undefined,
): readonly AdminMenuDestination[] {
  if (!matrix) return [];
  return ADMIN_MENU_DESTINATIONS.filter(
    ({ page, href }) =>
      isFeatureHrefVisible(href, features) &&
      (!page.fullAdminOnly || isFullAdmin === true) &&
      canOpenAdminPathWithMatrix(matrix, href),
  );
}

/**
 * A hub is drawn when the officer can open one of its pages and its root
 * would open. The fee console, Rooms & Beds, a page every administrator can
 * open, and a finance page filed in another hub do not open their hub, so
 * they must not put that hub in the menu.
 */
function hubIsShown(
  hubKey: string,
  rootHref: string,
  open: readonly AdminMenuDestination[],
  matrix: AdminPermissionMatrix,
): boolean {
  return (
    open.some((destination) => destination.page.hub === hubKey) &&
    canOpenAdminPathWithMatrix(matrix, rootHref)
  );
}

/** Landings the palette offers while the hubs switch is on, and only when that root would open. */
export function visibleLandings(
  features: FeatureFlags,
  matrix: AdminPermissionMatrix | undefined,
  isFullAdmin: boolean | undefined,
): readonly AdminHubPage[] {
  if (!ADMIN_HUBS_LIVE || !matrix) return [];
  const open = visibleDestinations(features, matrix, isFullAdmin);
  return ADMIN_PAGES.filter(
    (page) => isHubRootLanding(page) && hubIsShown(page.hub, page.hubPath, open, matrix),
  );
}

function queuePage(
  queue: AdminWorkQueue,
  clubToday: CalendarDate,
): AdminHubPage | undefined {
  if (queue.paletteView) return getAdminPage(queue.paletteView.page);
  const path = queue.href(clubToday).split(/[?#]/)[0] ?? "";
  return ADMIN_MENU_DESTINATIONS.find((destination) => destination.href === path)
    ?.page;
}

function visibleQueues(
  clubToday: CalendarDate,
  features: FeatureFlags,
  matrix: AdminPermissionMatrix | undefined,
): readonly AdminWorkQueue[] {
  if (!matrix) return [];
  return ADMIN_WORK_QUEUES.filter((queue) =>
    isAdminWorkQueueVisible(queue, clubToday, features, matrix),
  );
}

/**
 * Queues whose number sits on this hub. Home sums every visible queue. A
 * queue's page adds to that page's hub, and the two dated Bookings views
 * (`paletteView`) add to Bookings with it.
 */
function queuesForHub(
  hubKey: string,
  queues: readonly AdminWorkQueue[],
  clubToday: CalendarDate,
): readonly AdminWorkQueue[] {
  if (hubKey === "dashboard") return queues;
  return queues.filter((queue) => queuePage(queue, clubToday)?.hub === hubKey);
}

export interface HubMenuBadge {
  readonly count: number;
  readonly danger: boolean;
}

/**
 * What a screen reader hears for a count badge, beside its hub or page name.
 * The danger colour marks a queue that needs action soon (a refund owed, a
 * deletion request, a broken sync), so it is said, not only shown.
 */
export function hubBadgeSpokenText(badge: HubMenuBadge): string {
  return badge.danger ? `${badge.count} waiting, urgent` : `${badge.count} waiting`;
}

function badgeFor(
  queues: readonly AdminWorkQueue[],
  counts: AdminPendingCounts,
  withhold: boolean,
): HubMenuBadge | null {
  if (withhold || queues.some((queue) => isAdminWorkQueueUnavailable(queue, counts))) {
    return null;
  }
  const contributing = queues.filter(
    (queue) => adminWorkQueueCount(queue, counts) > 0,
  );
  const count = contributing.reduce(
    (sum, queue) => sum + adminWorkQueueCount(queue, counts),
    0,
  );
  if (count <= 0) return null;
  return {
    count,
    danger: contributing.some((queue) => queue.tone === "danger"),
  };
}

export interface HubMenuRow {
  readonly key: string;
  readonly label: string;
  readonly href: string;
  readonly badge: HubMenuBadge | null;
}

export interface HubMenuModel {
  readonly rows: readonly HubMenuRow[];
  /**
   * The counts request failed, or a visible queue could not be counted.
   * Shown even when this officer has no Home link. Other hubs still show
   * no number.
   */
  readonly homeCountsFailed: boolean;
  readonly homeCountsPartial: boolean;
}

/**
 * The hub links to draw, in registry order. A hub with no page this officer
 * can open is left out, and so is a hub whose root would not open.
 * `countsStatus` `"error"` means the whole pending-counts request failed.
 */
export function hubMenuModel(
  keys: readonly string[],
  features: FeatureFlags,
  matrix: AdminPermissionMatrix | undefined,
  isFullAdmin: boolean | undefined,
  clubToday: CalendarDate,
  counts: AdminPendingCounts,
  countsStatus: "loading" | "ok" | "error",
): HubMenuModel {
  const open = visibleDestinations(features, matrix, isFullAdmin);
  const queues = visibleQueues(clubToday, features, matrix);
  const wholeFailed = countsStatus === "error";
  const anyUnavailable = queues.some((queue) =>
    isAdminWorkQueueUnavailable(queue, counts),
  );
  const wanted = new Set(keys);
  const rows: HubMenuRow[] = [];
  for (const hub of ADMIN_HUBS) {
    if (!wanted.has(hub.key)) continue;
    if (!matrix || !hubIsShown(hub.key, hubRoot(hub.prefix), open, matrix)) continue;
    rows.push({
      key: hub.key,
      label: hub.label,
      href: hubRoot(hub.prefix),
      badge: badgeFor(queuesForHub(hub.key, queues, clubToday), counts, wholeFailed),
    });
  }
  return {
    rows,
    homeCountsFailed: wholeFailed || anyUnavailable,
    homeCountsPartial: !wholeFailed && anyUnavailable,
  };
}

/**
 * Badge on one landing-page link, keyed by the page's id. A queue that failed
 * to count contributes no number, so a failure never looks like zero.
 */
export function pageQueueBadges(
  clubToday: CalendarDate,
  counts: AdminPendingCounts,
  features: FeatureFlags,
  matrix: AdminPermissionMatrix | undefined,
): ReadonlyMap<string, HubMenuBadge> {
  const byPage = new Map<string, AdminWorkQueue[]>();
  for (const queue of visibleQueues(clubToday, features, matrix)) {
    const page = queuePage(queue, clubToday);
    if (!page) continue;
    const group = byPage.get(page.id);
    if (group) group.push(queue);
    else byPage.set(page.id, [queue]);
  }
  const shown = new Map<string, HubMenuBadge>();
  for (const [id, queues] of byPage) {
    const badge = badgeFor(queues, counts, false);
    if (badge) shown.set(id, badge);
  }
  return shown;
}
