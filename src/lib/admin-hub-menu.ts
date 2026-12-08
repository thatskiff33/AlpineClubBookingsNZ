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
import { hubRoot, type AdminHubPage } from "@/lib/admin-hubs/define";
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

/** Landings the palette offers, and only while the hubs switch is on. */
export function visibleLandings(
  features: FeatureFlags,
  matrix: AdminPermissionMatrix | undefined,
  isFullAdmin: boolean | undefined,
): readonly AdminHubPage[] {
  if (!ADMIN_HUBS_LIVE) return [];
  const open = new Set(
    visibleDestinations(features, matrix, isFullAdmin).map(
      (destination) => destination.page.hub,
    ),
  );
  return ADMIN_PAGES.filter(
    (page) => page.kind === "landing" && open.has(page.hub),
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
  /** Home's counts failed. Other hubs simply show no number. */
  readonly homeCountsFailed: boolean;
  readonly homeCountsPartial: boolean;
}

/**
 * The hub links to draw, in registry order, with an empty hub left out.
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
    if (!open.some((destination) => destination.page.hub === hub.key)) continue;
    rows.push({
      key: hub.key,
      label: hub.label,
      href: hubRoot(hub.prefix),
      badge: badgeFor(queuesForHub(hub.key, queues, clubToday), counts, wholeFailed),
    });
  }
  const homeShown = rows.some((row) => row.key === "dashboard");
  return {
    rows,
    homeCountsFailed: homeShown && (wholeFailed || anyUnavailable),
    homeCountsPartial: homeShown && !wholeFailed && anyUnavailable,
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
  const badges = new Map<string, { count: number; danger: boolean; failed: boolean }>();
  for (const queue of visibleQueues(clubToday, features, matrix)) {
    const page = queuePage(queue, clubToday);
    if (!page) continue;
    const current = badges.get(page.id) ?? { count: 0, danger: false, failed: false };
    if (isAdminWorkQueueUnavailable(queue, counts)) {
      current.failed = true;
    } else {
      const count = adminWorkQueueCount(queue, counts);
      current.count += count;
      if (count > 0 && queue.tone === "danger") current.danger = true;
    }
    badges.set(page.id, current);
  }
  const shown = new Map<string, HubMenuBadge>();
  for (const [id, badge] of badges) {
    if (!badge.failed && badge.count > 0) {
      shown.set(id, { count: badge.count, danger: badge.danger });
    }
  }
  return shown;
}
