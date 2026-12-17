// Where an admin page lives, asked of the hub registry (epic #4468, C17 #4814).
//
// A page has two addresses while the hubs move: its old path and its hub path,
// and `ADMIN_HUBS_LIVE` decides which one the app links and serves. A spec that
// writes `/\/admin\/payments/` by hand is right in only one state. Specs ask
// `adminUrl(id)` for the page's exact URL, or `adminHref` (the URL the app
// links, `INV-SSOT-002`) through `adminUrlPattern` when the expectation carries
// a query, so one assertion holds before and after the flip.
// `admin-url-census.test.ts` refuses a literal admin path in a `toHaveURL`, a
// `waitForURL`, a `[href…]` selector and a `toHaveAttribute("href", …)`;
// `adminHrefPattern` is the matcher for the last.
import { escapeRegExp } from "@/lib/escape-regexp";
import {
  ADMIN_PAGES,
  getAdminPage,
  servedAdminPathname,
  type AdminPageId,
} from "@/lib/admin-hubs";
import type { PAYMENT_DATASET_QUERY_KEYS } from "@/lib/admin-dataset-reset-state";

export { adminHref, adminTabHref } from "@/lib/admin-hubs";

export interface AdminUrlPatternOptions {
  /** One more path segment under `href`: a detail page under its list page. */
  readonly child?: boolean;
  /** A query parameter the URL must carry, with any value. */
  readonly requiredParam?: string;
}

/**
 * The anchored source for `href`'s path (and its query, when it has one), then
 * optionally more query and a fragment. Both public matchers are built from it,
 * so a link's `href` attribute and a page's URL cannot be matched two ways.
 */
function targetSource(
  href: string,
  { child = false, requiredParam }: AdminUrlPatternOptions,
): string {
  const [path = "", query] = href.split("?", 2);
  if (!path.startsWith("/admin")) {
    throw new Error(`adminUrlPattern: ${href} is not an admin href`);
  }
  if (query !== undefined && requiredParam !== undefined) {
    throw new Error("adminUrlPattern: requiredParam needs an href without a query");
  }
  const segment = child ? "/[^/?#]+" : "";
  let rest: string;
  if (query !== undefined) {
    rest = `\\?${escapeRegExp(query)}(?:[&#].*)?`;
  } else if (requiredParam !== undefined) {
    rest = `\\?(?:[^#]*&)?${escapeRegExp(requiredParam)}=.*`;
  } else {
    rest = "(?:[?#].*)?";
  }
  // A registered `[param]` segment stands for any one segment.
  const pathPattern = path
    .split("/")
    .map((part) => (/^\[[^\]]+\]$/.test(part) ? "[^/?#]+" : escapeRegExp(part)))
    .join("/");
  return `${pathPattern}${segment}${rest}`;
}

/**
 * The exact URL expectation for page `id` at the address the switch serves it
 * from (`live` defaults to `ADMIN_HUBS_LIVE`; the unit tests pass both). Each
 * `[param]` segment matches exactly one path segment, so a detail page needs no
 * `child` option: `adminUrl("member-detail")` matches `/admin/members/cm1` but
 * not `/admin/members` or `/admin/members/cm1/merge`.
 */
export function adminUrl(
  id: AdminPageId,
  options: AdminUrlPatternOptions = {},
  live?: boolean,
): RegExp {
  return adminUrlPattern(servedAdminPathname(getAdminPage(id).oldPath, live), options);
}

/** Typed from the Payments dataset keys, so renaming the parameter there breaks the build. */
type PaymentsSettledParam = Extract<
  (typeof PAYMENT_DATASET_QUERY_KEYS)[number],
  "lastUpdatedFrom"
>;

/**
 * The query parameter each self-moving list writes into its own address on a
 * bare load (`useAdminListUrlSync` over `replaceOwnSearch`,
 * src/hooks/own-address.ts): Payments its default date window, Subscriptions
 * its season year (deliberately outside `SUBSCRIPTION_DATASET_QUERY_KEYS`, so a
 * literal). Booking Requests is not here: a spec opens it on a named `?tab=`,
 * which it never rewrites. `admin-url-census.test.ts` derives its rows from this
 * map: it checks the page's source text calls `useAdminListUrlSync(` and
 * `params.set("<key>",`, a source-text tie rather than proof that every load
 * writes the parameter, and it refuses a bare `adminUrl(<id>` wait on these ids.
 */
export const SETTLED_PARAM = {
  payments: "lastUpdatedFrom" satisfies PaymentsSettledParam,
  subscriptions: "seasonYear",
} as const satisfies Partial<Record<AdminPageId, string>>;

/** An admin page that rewrites its own address on a bare load. */
export type SelfMovingAdminPageId = keyof typeof SETTLED_PARAM;

/** Whether `id` is a self-moving list, so a wait on it needs `adminSettledUrl`. */
export function isSelfMovingAdminPage(id: AdminPageId): id is SelfMovingAdminPageId {
  return Object.hasOwn(SETTLED_PARAM, id);
}

/**
 * The URL expectation for a self-moving list once it has written its own query
 * (docs/E2E_PLAYWRIGHT.md, flake invariant 9). Opened bare, the page matches
 * `adminUrl(id)` before its first effect rewrites the address and refetches,
 * so an assertion made then can read the list it is about to replace. Waiting
 * on this pattern refuses the bare address. Specs wait rather than open the
 * settled address because Payments' default window is club-today.
 */
export function adminSettledUrl(id: SelfMovingAdminPageId, live?: boolean): RegExp {
  return adminUrl(id, { requiredParam: SETTLED_PARAM[id] }, live);
}

/**
 * An anchored expectation for the URL a page is open at: any origin, exactly
 * `href`'s path (and its query, when it has one), then optionally more query
 * and a fragment. `/admin/payments` matches `/admin/payments?status=failed`
 * but not `/admin/payments-report` or `/admin/finance/payments`.
 */
export function adminUrlPattern(
  href: string,
  options: AdminUrlPatternOptions = {},
): RegExp {
  return new RegExp(`^[a-z][a-z0-9+.-]*://[^/?#]+${targetSource(href, options)}$`);
}

/**
 * The same expectation for a link's `href` attribute, which the app writes as a
 * root-relative path with no origin. `toHaveAttribute("href", …)` takes it.
 */
export function adminHrefPattern(
  href: string,
  options: AdminUrlPatternOptions = {},
): RegExp {
  return new RegExp(`^${targetSource(href, options)}$`);
}

/**
 * Every static, menu-listed page whose directory has moved under its hub: the
 * pages whose old and hub URLs redirect to each other. Both hub specs draw from
 * it, the on-state one every page, the off-state one a page per hub.
 */
export const MOVED_STATIC_PAGES = ADMIN_PAGES.filter(
  (entry) => entry.moved && entry.kind === "page" && !entry.oldPath.includes("["),
);

/** A redirect's `Location`, resolved against any origin, for comparison by part. */
export function redirectTarget(location: string): URL {
  return new URL(location, "http://hubs.invalid");
}
