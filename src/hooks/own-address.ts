/**
 * The one writer for a client page changing only the query of its own address
 * (INV-SSOT): a tab, filter, sort or page an admin list keeps in the URL.
 *
 * It replaces the current history entry natively rather than through
 * `router.replace`. Next integrates `history.replaceState` into its router, so
 * `usePathname` and `useSearchParams` follow the new address with no server
 * round trip (node_modules/next/dist/docs/app/getting-started/linking-and-navigating.md,
 * "Native History API"): its patched `replaceState` restores the tree it
 * already has at the new address rather than fetching one
 * (next/dist/client/components/app-router.js). A `router.replace` is a soft
 * navigation: it refetched the page and dropped its `<title>` while it did, so
 * screen readers heard no page name (#5155, ALP-903's
 * e2e/admin-search-address-title.spec.ts).
 *
 * The path, and the hash, stay the browser's own, so the served and canonical
 * forms of a moved admin page (`servedAdminPathname`, docs/ARCHITECTURE.md)
 * never drift. Back is unchanged: the current entry is replaced, as before.
 *
 * Only for keys the server need not render again: keys its tree does not read,
 * or reads only as a client component's starting state (the finance ratio
 * explorer's). A native write renders nothing on the server, so a page whose
 * server content follows a key it changes would go stale. Those keep
 * `router.replace` and are listed in
 * src/lib/__tests__/own-address-writer-census.test.ts.
 */
export function replaceOwnSearch(params: URLSearchParams | string): void {
  const query = new URLSearchParams(params).toString();
  // Next patches `replaceState` in its root's effect. On a full page load a
  // page's first effects run before it (children first), so a list writing its
  // defaults on mount (Payments' date range) would reach the browser's own
  // `replaceState`: the router would not hear of it. Every effect of one commit
  // runs before a microtask, so by then the patch is in place. Always deferred:
  // whether Next has patched cannot be told from the function, as another
  // wrapper (Sentry's history breadcrumbs) may sit there first.
  queueMicrotask(() => writeOwnSearch(query));
}

function writeOwnSearch(query: string): void {
  const { pathname, search, hash } = window.location;
  if (new URLSearchParams(search).toString() === query) return;
  const url = `${pathname}${query ? `?${query}` : ""}${hash}`;
  const state: unknown = window.history.state;
  if (!carriesRouterMarker(state)) {
    // No Next router state on this entry: keep whatever state there is.
    window.history.replaceState(state, "", url);
    return;
  }
  window.history.replaceState(withoutRouterMarkers(state), "", url);
  // Next's patch copies its markers back as it tells the router. If nothing
  // did, no router is listening: put them back, so Back and Forward still
  // restore this entry rather than reload the page.
  if (!carriesRouterMarker(window.history.state)) window.history.replaceState(state, "", url);
}

function carriesRouterMarker(state: unknown): state is Record<string, unknown> {
  if (state === null || typeof state !== "object") return false;
  const marked = state as Record<string, unknown>;
  return Boolean(marked.__NA || marked._N);
}

/**
 * The history state without the router's own markers. Next's patched
 * `replaceState` treats state carrying `__NA` (or the old router's `_N`) as its
 * own write and passes it straight through, so `usePathname` and
 * `useSearchParams` would never hear of the new address. Without them, it
 * copies its markers and tree back in itself (`copyNextJsInternalHistoryState`)
 * and tells the router; any other state is kept.
 */
function withoutRouterMarkers(state: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...state };
  delete rest.__NA;
  delete rest._N;
  return rest;
}

/** The query of `href` (a path, an absolute URL or a bare query), normalised as `replaceOwnSearch` writes it. */
export function searchOf(href: string): string {
  const start = href.indexOf("?");
  if (start === -1) return "";
  const end = href.indexOf("#", start);
  return new URLSearchParams(href.slice(start + 1, end === -1 ? undefined : end)).toString();
}
