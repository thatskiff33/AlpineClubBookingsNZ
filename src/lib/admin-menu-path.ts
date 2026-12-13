/**
 * How the app names an admin page in words (C18 #4815; `INV-SSOT`): the label
 * it is shown under, and the hub menu path an instruction gives to reach it.
 *
 * Both read the hub registry, so an instruction such as "Set a currency at
 * Admin → Club settings → Club Currency & Locale" names the menu an officer
 * actually sees, in either switch state, and cannot keep a menu group that no
 * longer exists once a page moves. Client-safe: the registry is, and so is the
 * hut-leader plural.
 */
import { DEFAULT_HUT_LEADER_LABEL, pluralHutLeaderLabel } from "@/config/hut-leader-label";
import { ADMIN_HUBS, getAdminPage, type AdminPageId } from "@/lib/admin-hubs";
import { isAdminMenuDestination, isHubRootLanding } from "@/lib/admin-hubs/define";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";

/**
 * The label an admin page is shown under, for the sidebar, the palette and a
 * written menu path alike, keyed by its registry id: the club's plural
 * hut-leader term on Hut Leaders (#3976), the given label everywhere else.
 */
export function adminPageLabel(
  page: { readonly id: string; readonly label: string },
  { hutLeaderLabel }: { readonly hutLeaderLabel: string },
): string {
  return page.id === "hut-leaders" ? pluralHutLeaderLabel(hutLeaderLabel) : page.label;
}

/**
 * The label page `id` is shown under, by its registry id: for a sentence that
 * names a page without giving its path ("Open Modules"), so the name cannot
 * drift from the menu either.
 */
export function adminPageLabelById(
  id: AdminPageId,
  { hutLeaderLabel = DEFAULT_HUT_LEADER_LABEL }: { readonly hutLeaderLabel?: string } = {},
): string {
  return adminPageLabel(getAdminPage(id), { hutLeaderLabel });
}

/** Between two steps of a written menu path. */
const MENU_STEP = " → ";

/**
 * Where page `id` sits in the admin menu, as an instruction writes it:
 * `Admin → <hub> → <page>`, then each of `within` (a tab, a card, a field on
 * the page), for example `Admin → Website → Club Identity → Where members'
 * data is held`. A hub's landing is just `Admin → <hub>`. Only a page the menu
 * offers, or a hub landing, has a menu path: a detail, print or test page is
 * reached from another page, so naming one throws.
 *
 * While the hubs are off (`live` false, the rollback), the legacy sidebar
 * shows no hub, so the hub step is left out: `Admin → <page> → ...within`,
 * which that sidebar's grouping also makes true. A hub landing does not exist
 * then (`hub-landing.tsx` answers Not Found), so its path is `Admin` and
 * `within` alone: the admin portal, never a throw, because some callers build
 * their text when the module loads.
 */
export function adminMenuPath(
  id: AdminPageId,
  {
    within = [],
    hutLeaderLabel = DEFAULT_HUT_LEADER_LABEL,
    live = ADMIN_HUBS_LIVE,
  }: {
    readonly within?: readonly string[];
    readonly hutLeaderLabel?: string;
    readonly live?: boolean;
  } = {},
): string {
  const page = getAdminPage(id);
  const hub = ADMIN_HUBS.find((candidate) => candidate.key === page.hub);
  if (!hub) throw new Error(`adminMenuPath(${id}): no hub "${page.hub}"`);
  const hubStep = live ? [hub.label] : [];
  if (isHubRootLanding(page)) return ["Admin", ...hubStep, ...within].join(MENU_STEP);
  if (!isAdminMenuDestination(page)) {
    throw new Error(`adminMenuPath(${id}): a ${page.kind} page is not in the menu`);
  }
  return ["Admin", ...hubStep, adminPageLabel(page, { hutLeaderLabel }), ...within].join(MENU_STEP);
}
