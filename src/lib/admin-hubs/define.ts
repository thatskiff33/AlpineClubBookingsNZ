/**
 * The shape of one admin hub and its pages (epic #4468, C1 #4798).
 *
 * Relative, type-only imports: see `release.ts` for why nothing under
 * `src/lib/admin-hubs/` may use the `@/` alias.
 */
import type { AdminPermissionArea } from "../admin-permissions";
import type { FeatureFlagKey } from "../../config/schema";

/**
 * How a page is ADMITTED, as `canOpenAdminPath` decides it today.
 *
 * - `area`: the route map's area, at `view` (opening a page is a read).
 * - `any-admin`: `ANY_ADMIN_ADMISSION_PATHS` — any one admin area admits.
 * - `fees-or`: the consolidated fee console's bookings-OR-finance rule.
 * - `rooms-beds-or`: Rooms & Beds' lodge-OR-bookings rule.
 *
 * The three special rules still carry a route-map `area` on the entry, because
 * the route map resolves every path to one area and C2 (#4799) generates that
 * map; the special rules' paths are generated from this field too.
 */
export type AdminPageAdmission =
  | "area"
  | "any-admin"
  | "fees-or"
  | "rooms-beds-or";

/**
 * What a page is FOR, which decides whether the hub menu (C13) and the command
 * palette (S2) may offer it. Only a `page` is a destination; the rest are
 * reached from one, or not at all.
 *
 * - `page`: a screen an officer opens on purpose.
 * - `landing`: the hub's own root (C13 #4810). The hub menu links the hub here.
 *   It is not a page inside itself: `isAdminMenuDestination` stays `kind === "page"`.
 * - `detail`: one record's screen, reached from its list: any `[param]` path,
 *   and a static path that names its record in the query and cannot open
 *   without it (`display/preview`, S2 #4797).
 * - `print`: a printable view of one record.
 * - `test`: a test-only probe that 404s in production.
 *
 * There is no redirect-only page: an old URL that only forwards is an
 * `AdminRetiredPage` (C18 #4815), redirected by `next.config.ts`, never a
 * `page.tsx` that calls `redirect()`.
 */
export type AdminPageKind = "page" | "landing" | "detail" | "print" | "test";

/** One page as a hub fragment writes it. Omitted fields take the defaults below. */
export interface AdminHubPageInput {
  /** Stable key for `adminHref`; unique across every hub. */
  readonly id: string;
  readonly label: string;
  /** Today's URL, from the page directory on disk; `[name]` marks a dynamic segment. */
  readonly oldPath: `/admin/${string}`;
  /**
   * The page's route-map area. Since C2 (#4799) this DECIDES what
   * `getAdminRouteRequirement` answers for the old and the hub path: the page
   * half of the map is generated from it (`security-map.ts`).
   */
  readonly area: AdminPermissionArea;
  /** Defaults to `"area"`. */
  readonly admission?: AdminPageAdmission;
  /**
   * Every module the page needs; since C2 (#4799) these generate its module
   * gates, at both paths, failing closed over its whole directory. Defaults to
   * none.
   */
  readonly flags?: readonly FeatureFlagKey[];
  /** Defaults to `"page"`. */
  readonly kind?: AdminPageKind;
  /** The menu hides the page from anyone but a Full Admin. Defaults to `false`. */
  readonly fullAdminOnly?: boolean;
  /**
   * Words the command palette (S2 #4797) also finds the page by: synonyms,
   * acronyms and the names of things on it that its label does not say. They
   * only widen the match; they never decide who is offered the page. Defaults
   * to none.
   */
  readonly keywords?: readonly string[];
  /**
   * The page's `?tab=` values, the first being the one it opens on, for a page
   * that holds a page merged into it (S1 #4796). `adminTabHref` links a tab and
   * `parseAdminPageTab` reads one, so a link, a retired page's redirect and the
   * page itself cannot disagree. Defaults to none.
   */
  readonly tabs?: readonly string[];
  /**
   * In-page section ids another page links to with `adminAnchorHref` (S1
   * #4796), each rendered as an element `id` on the page. Defaults to none.
   */
  readonly anchors?: readonly string[];
  /**
   * The page IS its hub's root URL, instead of keeping its directory under the
   * hub prefix. Home's dashboard does this, and so does every other hub's
   * landing (C13 #4810).
   */
  readonly landing?: true;
  /** Whether C4–C12 has moved the page's directory under its hub yet. */
  readonly moved: boolean;
}

export interface AdminHubInput {
  /** Stable hub key. */
  readonly key: string;
  readonly label: string;
  /** The hub's URL segment: every hub path sits under `/admin/<prefix>`. */
  readonly prefix: string;
  readonly pages: readonly AdminHubPageInput[];
}

/** One page, normalised: every field explicit, and its hub path derived. */
export interface AdminHubPage {
  readonly id: string;
  readonly label: string;
  readonly hub: string;
  readonly oldPath: string;
  readonly hubPath: string;
  readonly area: AdminPermissionArea;
  readonly admission: AdminPageAdmission;
  readonly flags: readonly FeatureFlagKey[];
  readonly kind: AdminPageKind;
  readonly fullAdminOnly: boolean;
  readonly keywords: readonly string[];
  readonly tabs: readonly string[];
  readonly anchors: readonly string[];
  readonly moved: boolean;
}

/** Whether the hub menu and the command palette may offer this page. */
export function isAdminMenuDestination(page: AdminHubPage): boolean {
  return page.kind === "page";
}

/**
 * A hub root other than Home (C13 #4810). Born at the hub path, so `moved`
 * stays false and `buildAdminUrlRules` adds no redirect (`oldPath ===
 * hubPath`). A premise that every page of a hub has moved counts the pages
 * that had a directory to move, and leaves this out. Home's dashboard is
 * `landing: true` with kind `page`, so it is not one of these.
 */
export function isHubRootLanding(page: Pick<AdminHubPage, "kind">): boolean {
  return page.kind === "landing";
}

/**
 * Each registry path's static head, worked out once. With the hubs live, every
 * admission check on a hub path asks it for every page (C18 #4815 review).
 * Only registry paths are passed in today, a few hundred at most. The cap
 * keeps that true by construction: were a caller ever to pass request
 * pathnames, the memo stops growing and the answer is simply recomputed.
 */
const STATIC_HEADS = new Map<string, string>();
const STATIC_HEADS_LIMIT = 2048;

/** A path up to its first dynamic segment, so `[id]` covers a real value. */
export function staticHead(path: string): string {
  let head = STATIC_HEADS.get(path);
  if (head === undefined) {
    const segments = path.split("/");
    const dynamic = segments.findIndex((segment) => segment.startsWith("["));
    head = dynamic === -1 ? path : segments.slice(0, dynamic).join("/");
    if (STATIC_HEADS.size < STATIC_HEADS_LIMIT) STATIC_HEADS.set(path, head);
  }
  return head;
}

/** `pathname` equals `head`, or sits beneath it. The slash keeps a lookalike prefix out. */
export function pathCovers(head: string, pathname: string): boolean {
  return pathname === head || isStrictlyBeneath(pathname, head);
}

/** `pathname` sits beneath `head`: `head` then a slash, without building the prefix. */
function isStrictlyBeneath(pathname: string, head: string): boolean {
  return (
    pathname.length > head.length && pathname[head.length] === "/" && pathname.startsWith(head)
  );
}

/**
 * The page owns `pathname` when it is the page, beneath the page's static
 * head, or a directory above the page. `/admin/settings/stripe` owns the
 * Stripe setup page; `/admin/finance/x123` owns nothing.
 */
export function pageOwnsPath(
  page: Pick<AdminHubPage, "oldPath" | "hubPath">,
  pathname: string,
): boolean {
  return ownsVia(page.oldPath, pathname) || ownsVia(page.hubPath, pathname);
}

function ownsVia(path: string, pathname: string): boolean {
  return (
    pathCovers(staticHead(path), pathname) ||
    path === pathname ||
    isStrictlyBeneath(path, pathname)
  );
}

/**
 * Identity at runtime; `const` keeps every id and path a literal type, which is
 * what lets `adminHref` refuse an unknown id at compile time.
 */
export function defineHub<const H extends AdminHubInput>(hub: H): H {
  return hub;
}

/** `/admin/<prefix>`, the root every one of the hub's paths sits under. */
export function hubRoot(prefix: string): `/admin/${string}` {
  return `/admin/${prefix}`;
}

/**
 * The hub path is DERIVED, never written: the page's directory keeps its whole
 * relative path under the hub prefix (`/admin/payments` ->
 * `/admin/finance/payments`, `/admin/members/[id]/merge` ->
 * `/admin/membership/members/[id]/merge`). A move is then one `git mv` of the
 * directory, and a page cannot be separated from the pages nested under it.
 */
export function normaliseHubPage(
  hub: AdminHubInput,
  page: AdminHubPageInput,
): AdminHubPage {
  const root = hubRoot(hub.prefix);
  return {
    id: page.id,
    label: page.label,
    hub: hub.key,
    oldPath: page.oldPath,
    hubPath: page.landing ? root : `${root}${page.oldPath.slice("/admin".length)}`,
    area: page.area,
    admission: page.admission ?? "area",
    flags: page.flags ?? [],
    kind: page.kind ?? "page",
    fullAdminOnly: page.fullAdminOnly ?? false,
    keywords: page.keywords ?? [],
    tabs: page.tabs ?? [],
    anchors: page.anchors ?? [],
    moved: page.moved,
  };
}

/**
 * A page that no longer exists because it was merged into another (S1 #4796),
 * or a redirect-only page retired into an exact redirect (C18 #4815). Its old
 * URL, and each of its `alsoFrom` URLs, redirects (307 for its first release,
 * permanent one release later) to the page it was merged into, at the tab or
 * section that now holds its content; `buildAdminUrlRules` generates one rule
 * per URL. A retired page is not a page: it has no file, no hub path and no
 * entry in the security map, because the redirect runs before the proxy and
 * nothing else is served at its URL.
 */
export interface AdminRetiredPage<
  Id extends string = string,
  Tab extends string = string,
  Anchor extends string = string,
> {
  /** The URL it was served at, which keeps working as a redirect. Static only. */
  readonly oldPath: `/admin/${string}`;
  /**
   * Other URLs it was served at that keep working as the same redirect, such as
   * the hub URL a redirect-only page had while it was still a page (C18 #4815).
   * Static only. Redirect sources only: the command palette offers the page once,
   * under `label`.
   */
  readonly alsoFrom?: readonly `/admin/${string}`[];
  readonly label: string;
  /** The registered page that now holds its content. */
  readonly mergedInto: Id;
  /** The `?tab=` of `mergedInto` that holds it, if any. */
  readonly tab?: Tab;
  /** The section of `mergedInto` that holds it, if any (one of its `anchors`). */
  readonly anchor?: Anchor;
}
