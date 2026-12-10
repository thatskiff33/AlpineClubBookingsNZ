// Where an admin page lives, asked of the hub registry (epic #4468, C17 #4814).
//
// A page has two addresses while the hubs move: its old path and its hub path,
// and `ADMIN_HUBS_LIVE` decides which one the app links and serves. A spec that
// writes `/\/admin\/payments/` by hand is right in only one state. Specs ask
// `adminHref` (the URL the app links, `INV-SSOT-002`) and turn it into an exact
// URL expectation with `adminUrlPattern`, so one assertion holds before and
// after the flip. `admin-url-census.test.ts` refuses a literal admin path in a
// `toHaveURL`, a `waitForURL`, a `[href…]` selector and a
// `toHaveAttribute("href", …)`; `adminHrefPattern` is the matcher for the last.
import { escapeRegExp } from "@/lib/escape-regexp";
import { getAdminPage, servedAdminPathname, type AdminPageId } from "@/lib/admin-hubs";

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
  const pathPattern = path.split("/").map((part) =>
    /^\[[^\]]+\]$/.test(part) ? "[^/?#]+" : escapeRegExp(part),
  ).join("/");
  return `${pathPattern}${segment}${rest}`;
}

export function adminUrl(id: AdminPageId, options: AdminUrlPatternOptions = {}, live?: boolean): RegExp {
  return adminUrlPattern(servedAdminPathname(getAdminPage(id).oldPath, live), options);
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
