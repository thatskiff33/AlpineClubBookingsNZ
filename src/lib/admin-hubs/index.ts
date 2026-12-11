/**
 * THE ADMIN HUB REGISTRY (epic #4468, C1 #4798; `INV-SSOT`).
 *
 * Every admin page, the hub it belongs to, its old URL, its hub URL and how it
 * is admitted, defined once; and every page retired by a merge, with where its
 * old URL now goes (`retired.ts`, S1 #4796). C2 generates the page half of the
 * security map from it, C3 the redirects and rewrites, C13 the hub menu and S2
 * the command palette. The epic plan, in #4468's body, says what each of those does.
 *
 * Officers open every page at its hub URL since C18 (#4815) set
 * `ADMIN_HUBS_LIVE`; the old URL answers a temporary redirect there. C4 (#4801) has moved the Website pages, C5 (#4802) the Finance pages, C6
 * (#4803) the Fees & booking rules pages, C7 (#4804) the Help & system pages,
 * C8 (#4805) the Messages & email pages, C9 (#4806) the Members pages, C10
 * (#4807) the Bookings pages, C11 (#4808) the Lodge pages under
 * `/admin/lodge-ops` and C12 (#4809) the Club settings pages under
 * `/admin/settings` (part 1 the setup pages and the four setup wizards; part 2
 * `modules`, `security`, `access-roles`, `privacy-retention`, `club-time`,
 * `club-format`, `environment`, `config-transfer` and `integrations`): their
 * files live under the hub,
 * and links go through `adminHref`, which returns the hub URL. With the switch
 * set back to `false` (the rollback), the old URL is served from that file by
 * a `beforeFiles` rewrite, the hub URL redirects back, and `adminHref` returns
 * the old URL.
 * In production the registry is read by the
 * security map — C2 (#4799) generates the page half of the route map, the
 * admission paths and the admin page module gates from it (`security-map.ts`),
 * the same answer at the old path and the hub path — and, since C3 (#4800), by
 * `next.config.ts` (the redirects and rewrites), the sidebar's active link
 * (`activeAdminHref`) and `revalidateAdminPage`.
 * `src/lib/__tests__/admin-hubs-registry.test.ts` names every importer.
 * Relative imports only (see `release.ts`).
 */
import { ADMIN_HUBS_LIVE } from "./release";
import {
  isAdminMenuDestination,
  normaliseHubPage,
  pathCovers,
  type AdminHubInput,
  type AdminHubPage,
  type AdminRetiredPage,
} from "./define";
import { ADMIN_RETIRED_PAGES } from "./retired";
import { DASHBOARD_HUB } from "./hubs/dashboard";
import { BOOKINGS_HUB } from "./hubs/bookings";
import { RULES_HUB } from "./hubs/rules";
import { FINANCE_HUB } from "./hubs/finance";
import { MEMBERS_HUB } from "./hubs/members";
import { LODGE_OPS_HUB } from "./hubs/lodge-ops";
import { WEBSITE_HUB } from "./hubs/website";
import { MESSAGES_HUB } from "./hubs/messages";
import { SYSTEM_HUB } from "./hubs/system";
import { SETTINGS_HUB } from "./hubs/settings";

export { ADMIN_RETIRED_PAGES };

/** The hubs, in menu order: the order the owner approved on #4468. */
export const ADMIN_HUBS = [
  DASHBOARD_HUB,
  BOOKINGS_HUB,
  RULES_HUB,
  FINANCE_HUB,
  MEMBERS_HUB,
  LODGE_OPS_HUB,
  WEBSITE_HUB,
  MESSAGES_HUB,
  SYSTEM_HUB,
  SETTINGS_HUB,
] as const satisfies readonly AdminHubInput[];

type AdminHubPageLiteral = (typeof ADMIN_HUBS)[number]["pages"][number];

/** Every registered page id, as a literal union: an unknown id does not compile. */
export type AdminPageId = AdminHubPageLiteral["id"];

/** Every page, normalised, in hub order. */
export const ADMIN_PAGES: readonly AdminHubPage[] = ADMIN_HUBS.flatMap((hub) =>
  hub.pages.map((page) => normaliseHubPage(hub, page)),
);

const PAGES_BY_ID: ReadonlyMap<string, AdminHubPage> = new Map(
  ADMIN_PAGES.map((page) => [page.id, page]),
);

type ParamNames<Path extends string> =
  Path extends `${string}[${infer Name}]${infer Rest}`
    ? Name | ParamNames<Rest>
    : never;

type ParamsFor<Id extends AdminPageId> = ParamNames<
  Extract<AdminHubPageLiteral, { id: Id }>["oldPath"]
>;

/** No argument for a static page; `{ id: "…" }` (each segment) for a dynamic one. */
type AdminHrefArgs<Id extends AdminPageId> = [ParamsFor<Id>] extends [never]
  ? []
  : [params: Record<ParamsFor<Id>, string>];

const DYNAMIC_SEGMENT = /\[([^\]/]+)\]/g;

/**
 * The URL a page is linked at: its OLD path while the switch is off or the page
 * has not moved, its hub path once both are true. Dynamic segments are filled
 * from `params` and URI-encoded.
 */
export function resolveAdminHref(
  page: AdminHubPage,
  live: boolean,
  params: Readonly<Record<string, string>> = {},
): string {
  const path = live && page.moved ? page.hubPath : page.oldPath;
  return path.replace(DYNAMIC_SEGMENT, (_segment, name: string) => {
    const value = params[name];
    if (value === undefined) {
      throw new Error(`adminHref(${page.id}): missing the "${name}" parameter`);
    }
    return encodeURIComponent(value);
  });
}

type DeclaredList<Id extends AdminPageId, Field extends "tabs" | "anchors"> =
  Extract<AdminHubPageLiteral, { id: Id }> extends { readonly [K in Field]: readonly (infer Value)[] }
    ? Value & string
    : never;

/** A `?tab=` value page `Id` declares; `never` for a page without tabs. */
export type AdminPageTab<Id extends AdminPageId> = DeclaredList<Id, "tabs">;

/** A section id page `Id` declares; `never` for a page without anchors. */
export type AdminPageAnchor<Id extends AdminPageId> = DeclaredList<Id, "anchors">;

/** Every page that declares tabs. */
export type AdminTabbedPageId = {
  [Id in AdminPageId]: [AdminPageTab<Id>] extends [never] ? never : Id;
}[AdminPageId];

/** A page the hub menu and the command palette may offer, and the URL to link it at. */
export interface AdminMenuDestination {
  readonly page: AdminHubPage;
  /** What `adminHref(page.id)` answers; a destination has no `[param]` to fill. */
  readonly href: string;
}

/**
 * Every menu destination (`isAdminMenuDestination`), in hub order, linked as
 * `adminHref` links it under today's switch. The command palette's index is
 * built from it (S2 #4797). C13's hub menu (`src/lib/admin-hub-menu.ts`)
 * filters this same list and is not imported here.
 */
export const ADMIN_MENU_DESTINATIONS: readonly AdminMenuDestination[] = ADMIN_PAGES.filter(
  isAdminMenuDestination,
).map((page) => ({ page, href: resolveAdminHref(page, ADMIN_HUBS_LIVE) }));

/** The registered page for an id; an id the registry does not know throws. */
export function getAdminPage(id: AdminPageId): AdminHubPage {
  const page = PAGES_BY_ID.get(id);
  if (!page) throw new Error(`admin hub registry: unknown admin page "${id}"`);
  return page;
}

/** The URL to link an admin page at, under today's `ADMIN_HUBS_LIVE`. */
export function adminHref<Id extends AdminPageId>(
  id: Id,
  ...args: AdminHrefArgs<Id>
): string {
  return resolveAdminHref(getAdminPage(id), ADMIN_HUBS_LIVE, args[0]);
}

/** A link to a page, as a back link or a menu item takes it: its `adminHref` and its label. */
export function adminLink<Id extends AdminPageId>(
  id: Id,
  ...args: AdminHrefArgs<Id>
): { href: string; label: string } {
  return { href: adminHref(id, ...args), label: getAdminPage(id).label };
}

/**
 * `href` with `tab` as its `?tab=` and `anchor` as its fragment; refuses a tab
 * or anchor the page does not declare. The first tab is the page's default, so
 * a link names it without a query, unless `nameDefaultTab` says to write it.
 */
function withTabAndAnchor(
  page: AdminHubPage,
  href: string,
  tab: string | undefined,
  anchor: string | undefined,
  nameDefaultTab = false,
): string {
  if (tab !== undefined && !page.tabs.includes(tab)) {
    throw new Error(`admin hub registry: ${page.id} has no "${tab}" tab`);
  }
  if (anchor !== undefined && !page.anchors.includes(anchor)) {
    throw new Error(`admin hub registry: ${page.id} has no "${anchor}" anchor`);
  }
  const query =
    tab !== undefined && (nameDefaultTab || tab !== page.tabs[0])
      ? `?tab=${encodeURIComponent(tab)}`
      : "";
  return `${href}${query}${anchor !== undefined ? `#${anchor}` : ""}`;
}

/** The URL to link one tab of a page at; the default tab has no query. */
export function adminTabHref<Id extends AdminTabbedPageId>(id: Id, tab: AdminPageTab<Id>): string {
  const page = getAdminPage(id);
  return withTabAndAnchor(page, resolveAdminHref(page, ADMIN_HUBS_LIVE), tab, undefined);
}

/** The URL to link one section of a page at. */
export function adminAnchorHref<Id extends AdminPageId>(
  id: Id,
  anchor: AdminPageAnchor<Id>,
): string {
  const page = getAdminPage(id);
  return withTabAndAnchor(page, resolveAdminHref(page, ADMIN_HUBS_LIVE), undefined, anchor);
}

/**
 * The tab a page is showing for its `?tab=` value: the value when the page
 * declares it, else the page's first (default) tab.
 */
export function parseAdminPageTab<Id extends AdminTabbedPageId>(
  id: Id,
  value: string | null | undefined,
): AdminPageTab<Id> {
  const { tabs } = getAdminPage(id);
  return (value != null && tabs.includes(value) ? value : tabs[0]) as AdminPageTab<Id>;
}

/**
 * The path of the page's FILE under `src/app/(admin)`: its hub path once its
 * directory has moved, its old path until then. The switch does not enter into
 * it. While off, a moved page's old URL is served from this file through a
 * `beforeFiles` rewrite; while on, its hub URL is served from it directly.
 *
 * It is what `revalidatePath` must be given (C3 #4800). Next tags a rendered
 * page with the path of the route that rendered it, never the URL the browser
 * asked for: `getImplicitTags(page, resolvedPathname)` in
 * `next/dist/server/app-render/app-render.js`, where `resolvedPathname` is the
 * matched route's own page path (`route-module.js`), and Next's `revalidatePath`
 * reference: "When using rewrites, you must pass the destination path".
 */
export function adminPageRoutePath(page: AdminHubPage): string {
  return page.moved ? page.hubPath : page.oldPath;
}

/** One whole `[name]` path segment. */
const DYNAMIC_PATH_SEGMENT = /^\[([^\]/]+)\]$/;

type RelocatedPath = "oldPath" | "hubPath";

/** A path segment parsed once: a literal, or the name of a `[name]` parameter. */
type PathSegment = { readonly literal: string } | { readonly param: string };

interface RelocationEntry {
  readonly oldPath: readonly PathSegment[];
  readonly hubPath: readonly PathSegment[];
}

function parsePath(path: string): readonly PathSegment[] {
  return path.split("/").map((segment) => {
    const dynamic = DYNAMIC_PATH_SEGMENT.exec(segment);
    return dynamic ? { param: dynamic[1]! } : { literal: segment };
  });
}

/**
 * Each MOVED page's two paths, parsed once per `pages` array and kept per
 * direction, longest `from` path first and in registry order within a length.
 * The first entry that matches is therefore the one the rule names: the
 * longest moved page at or above the path, the earlier page on a tie.
 */
const RELOCATION_ENTRIES = new WeakMap<
  readonly AdminHubPage[],
  Readonly<Record<RelocatedPath, readonly RelocationEntry[]>>
>();

function relocationEntries(
  pages: readonly AdminHubPage[],
  from: RelocatedPath,
): readonly RelocationEntry[] {
  let entries = RELOCATION_ENTRIES.get(pages);
  if (!entries) {
    const parsed = pages
      .filter((page) => page.moved && page.hubPath !== page.oldPath)
      .map((page) => ({ oldPath: parsePath(page.oldPath), hubPath: parsePath(page.hubPath) }));
    // Array.prototype.sort is stable, so registry order survives within a length.
    const longestFirst = (key: RelocatedPath) =>
      [...parsed].sort((a, b) => b[key].length - a[key].length);
    entries = { oldPath: longestFirst("oldPath"), hubPath: longestFirst("hubPath") };
    RELOCATION_ENTRIES.set(pages, entries);
  }
  return entries[from];
}

/** The parameters `pattern` binds at the head of `segments`, or null when it does not match. */
function matchHead(
  pattern: readonly PathSegment[],
  segments: readonly string[],
): Map<string, string> | null {
  for (let index = 0; index < pattern.length; index += 1) {
    const segment = pattern[index]!;
    const value = segments[index]!;
    if ("literal" in segment ? segment.literal !== value : value === "") return null;
  }
  const params = new Map<string, string>();
  pattern.forEach((segment, index) => {
    if ("param" in segment) params.set(segment.param, segments[index]!);
  });
  return params;
}

/**
 * `pathname` relocated from one of a MOVED page's two paths to the other: the
 * longest moved page whose `from` path is at or above it decides, its dynamic
 * segments carried across by name, whatever lies beneath kept. Anything no
 * moved page covers comes back unchanged. Only moved pages are read: an unmoved
 * page's hub path is served by nothing, so no browser can be at it.
 */
function relocateAdminPathname(
  pathname: string,
  pages: readonly AdminHubPage[],
  from: RelocatedPath,
  to: RelocatedPath,
): string {
  const segments = pathname.split("/");
  for (const entry of relocationEntries(pages, from)) {
    const pattern = entry[from];
    if (pattern.length > segments.length) continue;
    const params = matchHead(pattern, segments);
    if (!params) continue;
    const head = entry[to].map((segment) =>
      "literal" in segment ? segment.literal : params.get(segment.param)!,
    );
    return [...head, ...segments.slice(pattern.length)].join("/");
  }
  return pathname;
}

/**
 * An admin pathname in its OLD-path form: a moved page's hub path, or a path
 * beneath one, becomes the old path it relocates; anything else is unchanged.
 * It is the registry's `samePage()` key (C3 #4800).
 *
 * Use it wherever a `usePathname()` value is used as a KEY (help content, the
 * sidebar's highlight). While the switch is off a moved page is served at its
 * old URL by a rewrite, and the two renders disagree about the path: on the
 * server `usePathname()` reads the request Next rendered, the rewrite's
 * destination (Next's `usePathname` reference, "Avoid hydration mismatch with
 * rewrites"), while in the browser the router starts from `location`, the old
 * URL (`create-initial-router-state.js`). Both map to one answer here. Once the
 * switch is on the browser is at the hub path, and old-path keys still match.
 */
export function canonicalAdminPathname(
  pathname: string,
  pages: readonly AdminHubPage[] = ADMIN_PAGES,
): string {
  return relocateAdminPathname(pathname, pages, "hubPath", "oldPath");
}

/**
 * An admin pathname in the form the browser is served it at under the switch:
 * the old-path form while off, a moved page's hub path once on, as `adminHref`
 * links it. Use it wherever a `usePathname()` value becomes a URL (a return-to
 * link, a `router.replace` target): it is the same on the server and in the
 * browser, and it never sends the officer through a redirect.
 */
export function servedAdminPathname(
  pathname: string,
  live: boolean = ADMIN_HUBS_LIVE,
  pages: readonly AdminHubPage[] = ADMIN_PAGES,
): string {
  const canonical = canonicalAdminPathname(pathname, pages);
  return live ? relocateAdminPathname(canonical, pages, "oldPath", "hubPath") : canonical;
}

/** `segment` with its percent-escapes decoded; a malformed escape is left as it is. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Whether `pathname` (query and fragment ignored) reaches a registered page, at
 * its old or hub path or beneath one, only once letter case is ignored or a
 * percent-escape is decoded: `/admin/Site-Style`, `/admin/site%2Dstyle`.
 *
 * Next matches the `beforeFiles` rewrites without regard to case (it compiles
 * them with no `caseSensitive` option, whatever the config says), but the
 * proxy, the module gate and the layout guard decide on the path exactly as
 * written, where such a spelling matches no page's rule. Letter case is the
 * confirmed way in on next@16.4.3; an escaped spelling there renders the
 * public catch-all, not the page, and is refused only as a precaution against
 * a Next that starts rendering decoded paths. So admin page URLs are served
 * only at their exact spelling: the proxy answers this with a 404 and
 * `canOpenAdminPath` refuses it.
 * A dynamic segment matches any non-empty value, as Next's does.
 */
export function isInexactAdminPagePath(
  pathname: string,
  pages: readonly AdminHubPage[] = ADMIN_PAGES,
): boolean {
  const { patterns, lowercase } = pagePatterns(pages);
  // Asked on every request and every admission: with no capital and no escape,
  // nothing can differ. The whole string first, which needs no allocation.
  if (lowercase && !INEXACT_CANDIDATE.test(pathname)) return false;
  const path = pathname.split(/[?#]/)[0] ?? "";
  if (lowercase && !INEXACT_CANDIDATE.test(path)) return false;
  const segments = path.replace(/(.)\/+$/, "$1").split("/");
  return patterns.some((pattern) => {
    if (pattern.length > segments.length) return false;
    let inexact = false;
    for (const [index, part] of pattern.entries()) {
      const value = segments[index]!;
      if (DYNAMIC_PATH_SEGMENT.test(part)) {
        if (value === "") return false;
      } else if (value !== part) {
        if (decodeSegment(value).toLowerCase() !== part.toLowerCase()) return false;
        inexact = true;
      }
    }
    return inexact;
  });
}

const INEXACT_CANDIDATE = /[A-Z%]/;

const PAGE_PATTERNS = new WeakMap<
  readonly AdminHubPage[],
  { patterns: readonly string[][]; lowercase: boolean }
>();

/** Every page's old and hub path, split into segments, once per page list. */
function pagePatterns(pages: readonly AdminHubPage[]) {
  let cached = PAGE_PATTERNS.get(pages);
  if (!cached) {
    const paths = [...new Set(pages.flatMap((page) => [page.oldPath, page.hubPath]))];
    const patterns = paths.map((path) => path.split("/"));
    cached = {
      patterns,
      lowercase: patterns.every((pattern) =>
        pattern.every((part) => DYNAMIC_PATH_SEGMENT.test(part) || part === part.toLowerCase()),
      ),
    };
    PAGE_PATTERNS.set(pages, cached);
  }
  return cached;
}

/** `href` as the path the sidebar compares, its query or fragment kept on the end. */
function toOldAdminHref(href: string, pages: readonly AdminHubPage[]): string {
  const cut = href.search(/[?#]/);
  return cut === -1
    ? canonicalAdminPathname(href, pages)
    : canonicalAdminPathname(href.slice(0, cut), pages) + href.slice(cut);
}

/**
 * The sidebar's active link (C3 #4800): of `hrefs`, the deepest one the current
 * `pathname` is at or beneath, or `""` for none. Both sides are compared in
 * `canonicalAdminPathname` form, so a moved page's old path and hub path are the
 * SAME page here, whichever either side is written in, and the server and
 * browser renders cannot split.
 *
 * An href with a query (the sidebar's dated queue links) is never active, as
 * before: a pathname carries no query to match it.
 */
export function activeAdminHref(
  pathname: string,
  hrefs: readonly string[],
  pages: readonly AdminHubPage[] = ADMIN_PAGES,
): string {
  const current = canonicalAdminPathname(pathname, pages);
  let active = "";
  let activeLength = -1;
  for (const href of hrefs) {
    const target = toOldAdminHref(href, pages);
    const within = current === target || current.startsWith(`${target}/`);
    if (within && target.length > activeLength) {
      active = href;
      activeLength = target.length;
    }
  }
  return active;
}

/**
 * A redirect in the shape `next.config.ts` hands to Next. A 307 for now, a
 * retired page's included: a 308 is cached by the browser with no expiry, so
 * a rollback would leave old links bouncing to tabs the old code lacks. The
 * retired redirects become 308s one release after S1 (#4796) ships.
 */
export interface AdminUrlRedirect {
  readonly source: string;
  readonly destination: string;
  readonly permanent: false;
}

export interface AdminUrlRewrite {
  readonly source: string;
  readonly destination: string;
}

export interface AdminUrlRules {
  readonly redirects: AdminUrlRedirect[];
  /** `beforeFiles` only: the old URL must be served before the filesystem is tried. */
  readonly rewrites: { readonly beforeFiles: AdminUrlRewrite[] };
}

/**
 * `[name]` -> `:name`, Next's path-to-regexp spelling. Catch-all segments are
 * refused rather than guessed at: no admin page has one today.
 */
function toNextPattern(path: string): string {
  return path
    .split("/")
    .map((segment) => {
      if (!segment.startsWith("[")) return segment;
      const simple = /^\[([A-Za-z][A-Za-z0-9]*)\]$/.exec(segment);
      if (!simple) {
        throw new Error(`admin hub rules: unsupported dynamic segment "${segment}" in ${path}`);
      }
      return `:${simple[1]}`;
    })
    .join("/");
}

function dynamicSegmentCount(path: string): number {
  return path.split("/").filter((segment) => segment.startsWith("[")).length;
}

/**
 * Refuses a registry in which a dynamic page's rule would capture a static
 * sibling that is not moving with it (#4800 review). Rules match whole paths,
 * so `/admin/notices/:id` matches `/admin/notices/new`: if only `notice-detail`
 * had moved, its rules would send `/admin/notices/new` to
 * `/admin/<hub>/notices/new`, where no file is, in both switch states. A
 * dynamic page and every static page its pattern matches must share `moved`.
 */
function assertNoCapturedSibling(pages: readonly AdminHubPage[]): void {
  for (const dynamicPage of pages) {
    const pattern = dynamicPage.oldPath.split("/");
    if (!pattern.some((segment) => DYNAMIC_PATH_SEGMENT.test(segment))) continue;
    for (const sibling of pages) {
      if (sibling === dynamicPage || sibling.moved === dynamicPage.moved) continue;
      const segments = sibling.oldPath.split("/");
      if (segments.length !== pattern.length) continue;
      const captured = pattern.every((segment, index) =>
        DYNAMIC_PATH_SEGMENT.test(segment)
          ? !DYNAMIC_PATH_SEGMENT.test(segments[index]!)
          : segment === segments[index],
      );
      if (captured) {
        throw new Error(
          `admin hub rules: ${dynamicPage.id} (${dynamicPage.oldPath}) would capture ` +
            `${sibling.id} (${sibling.oldPath}); move them together`,
        );
      }
    }
  }
}

/** Every URL a retired page redirects from: its old path, then each `alsoFrom`. */
export function retiredAdminPageSources(retired: AdminRetiredPage): readonly string[] {
  return [retired.oldPath, ...(retired.alsoFrom ?? [])];
}

/**
 * A retired page's redirects (a 307 for its first release, then permanent;
 * see `AdminUrlRedirect`), one per source URL, each to the URL its content is
 * served at under the switch: the page it was merged into, at its tab and
 * section. Next merges the request's query into the destination's, the
 * destination's `tab` winning. Refuses a source that is dynamic or that any
 * registered page uses or sits beneath (a source beneath a page, such as
 * `/admin/display/settings` under `/admin/display`, is fine: the redirect is
 * exact and comes first), and a destination the registry does not have.
 */
function retiredRedirects(
  retired: AdminRetiredPage,
  live: boolean,
  pages: readonly AdminHubPage[],
): AdminUrlRedirect[] {
  const destination = retiredAdminPageHref(retired, live, pages);
  return retiredAdminPageSources(retired).map((source) => {
    if (source.includes("[")) {
      throw new Error(`admin hub rules: retired ${source} is dynamic`);
    }
    const clash = pages.find((page) =>
      [page.oldPath, page.hubPath].some((path) => pathCovers(source, path)),
    );
    if (clash) {
      throw new Error(`admin hub rules: retired ${source} is still ${clash.id}'s path`);
    }
    return { source, destination, permanent: false };
  });
}

/**
 * Where a retired page's content is served under the switch: the page it was
 * merged into, at its tab and section. Its redirects go here, and so does the
 * command palette's entry for its old name (S2 #4797), so the two cannot
 * disagree. Refuses a destination the registry does not have.
 *
 * The tab is written even when it is the page's default: a redirect keeps the
 * request's query, and only a `tab` in the destination overrides one the old
 * link carried; and a page may read a bare address as "open where the work
 * is" (Booking Requests, #4969), not as its first tab.
 */
export function retiredAdminPageHref(
  retired: AdminRetiredPage,
  live: boolean = ADMIN_HUBS_LIVE,
  pages: readonly AdminHubPage[] = ADMIN_PAGES,
): string {
  const target = pages.find((page) => page.id === retired.mergedInto);
  if (!target) {
    throw new Error(`admin hub rules: retired ${retired.oldPath} was merged into unknown ${retired.mergedInto}`);
  }
  return withTabAndAnchor(target, resolveAdminHref(target, live), retired.tab, retired.anchor, true);
}

/** Whether a rule's Next `source` pattern (`:name` a whole segment) matches `pathname` exactly. */
function sourceMatches(source: string, pathname: string): boolean {
  const pattern = source.split("/");
  const segments = pathname.split("/");
  return (
    pattern.length === segments.length &&
    pattern.every((part, index) =>
      part.startsWith(":") ? segments[index] !== "" : part === segments[index],
    )
  );
}

/**
 * Refuses a retired page listed twice, by any of its source URLs, and a
 * retired redirect whose destination another rule would redirect again: each
 * old link must be one hop.
 */
function assertRetiredOneHop(retired: readonly AdminUrlRedirect[], all: readonly AdminUrlRedirect[]): void {
  const seen = new Set<string>();
  for (const { source } of retired) {
    if (seen.has(source)) throw new Error(`admin hub rules: retired ${source} is listed twice`);
    seen.add(source);
  }
  for (const { source, destination } of retired) {
    const pathname = destination.split(/[?#]/)[0]!;
    const again = all.find((rule) => sourceMatches(rule.source, pathname));
    if (again) {
      throw new Error(
        `admin hub rules: retired ${source} would chain: ${pathname} is redirected again by ${again.source}`,
      );
    }
  }
}

/**
 * The redirects and rewrites for the MOVED pages, after the redirects of the
 * RETIRED ones (S1 #4796, C18 #4815), one per retired source URL. An unmoved
 * page has none. A registry in which a moved dynamic page would capture an
 * unmoved static sibling, or the reverse, is refused, and so is a retired URL
 * listed twice or a retired redirect that another rule would redirect again.
 *
 * The retired redirects come first, in both states, so no moved page's
 * pattern can claim a retired URL; each goes straight to where its
 * destination is served, so it is never a chain.
 *
 * - Off: the hub URL redirects (307) to the old URL, and a `beforeFiles`
 *   rewrite serves the old URL from the moved file, so the proxy, the module
 *   gate and the layout guard all see the old path. Next matches the rule in
 *   any letter case; `isInexactAdminPagePath` is how the proxy refuses the
 *   spellings the guards would not recognise.
 * - On: the old URL redirects (307) to the hub URL; no rewrites.
 *
 * Next passes the request's query through both. A page whose hub path is its
 * old path (Home's dashboard, and each hub-root landing) has nothing to redirect.
 *
 * The order is fixed, static paths before dynamic ones, as defence in depth
 * only: a hub path keeps its page's relative path, so even if `/notices/:id`
 * claimed `/notices/new` it would send it to the same file. A mutation probe
 * that removed the sort left the suite green, which is why this says so.
 */
export function buildAdminUrlRules(
  live: boolean,
  pages: readonly AdminHubPage[] = ADMIN_PAGES,
  retiredPages: readonly AdminRetiredPage[] = ADMIN_RETIRED_PAGES,
): AdminUrlRules {
  assertNoCapturedSibling(pages);
  const retired = retiredPages.flatMap((page) => retiredRedirects(page, live, pages));
  const moved = pages
    .filter((page) => page.moved && page.hubPath !== page.oldPath)
    .sort(
      (a, b) =>
        dynamicSegmentCount(a.oldPath) - dynamicSegmentCount(b.oldPath) ||
        a.oldPath.localeCompare(b.oldPath),
    );
  const pairs = moved.map((page) => ({
    oldUrl: toNextPattern(page.oldPath),
    hubUrl: toNextPattern(page.hubPath),
  }));

  const redirects: AdminUrlRedirect[] = [
    ...retired,
    ...pairs.map(({ oldUrl, hubUrl }) => ({
      source: live ? oldUrl : hubUrl,
      destination: live ? hubUrl : oldUrl,
      permanent: false as const,
    })),
  ];
  assertRetiredOneHop(retired, redirects);
  if (live) {
    return { redirects, rewrites: { beforeFiles: [] } };
  }
  return {
    redirects,
    rewrites: {
      beforeFiles: pairs.map(({ oldUrl, hubUrl }) => ({
        source: oldUrl,
        destination: hubUrl,
      })),
    },
  };
}
