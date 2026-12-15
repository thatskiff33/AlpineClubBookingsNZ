/**
 * The one writer for a client page changing only the query of its own address
 * (INV-SSOT): a tab, filter, sort or page an admin list keeps in the URL.
 *
 * It replaces the current history entry natively rather than through
 * `router.replace`. Next integrates `history.replaceState` into its router, so
 * `usePathname` and `useSearchParams` follow the new address with no server
 * round trip (node_modules/next/dist/docs/app/getting-started/linking-and-navigating.md,
 * "Native History API"; the router's patched `replaceState` keeps its own
 * history state, `copyNextJsInternalHistoryState` in
 * next/dist/client/components/app-router.js). A `router.replace` is a soft
 * navigation: it refetched the page and dropped its `<title>` while it did, so
 * screen readers heard no page name (#5155, ALP-903's
 * e2e/admin-search-address-title.spec.ts).
 *
 * The path, and the hash, stay the browser's own, so the served and canonical
 * forms of a moved admin page (`servedAdminPathname`, docs/ARCHITECTURE.md)
 * never drift. Back is unchanged: the current entry is replaced, as before.
 *
 * Only for a page whose server tree reads no `searchParams`: a native write
 * renders nothing on the server, so such a page would show stale content. Those
 * keep `router.replace` and are listed in
 * src/lib/__tests__/own-address-writer-census.test.ts.
 */
export function replaceOwnSearch(params: URLSearchParams | string): void {
  const query = new URLSearchParams(params).toString();
  const { pathname, search, hash } = window.location;
  if (new URLSearchParams(search).toString() === query) return;
  window.history.replaceState(window.history.state, "", `${pathname}${query ? `?${query}` : ""}${hash}`);
}

/** The query of `href` (a path, an absolute URL or a bare query), normalised as `replaceOwnSearch` writes it. */
export function searchOf(href: string): string {
  const start = href.indexOf("?");
  if (start === -1) return "";
  const end = href.indexOf("#", start);
  return new URLSearchParams(href.slice(start + 1, end === -1 ? undefined : end)).toString();
}
