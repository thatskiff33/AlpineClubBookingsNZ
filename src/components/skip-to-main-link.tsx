/**
 * The "Skip to main content" link, drawn once for every layout that has one
 * (ALP-897, `INV-SSOT`): the admin, member, public and finance layouts and the
 * public website chrome. It is the first thing a keyboard user reaches, hidden
 * until it has focus, and jumps past the top bar and sidebar to the layout's
 * `<main id="main-content">`. The layout must still draw that `<main>`: a
 * programmatically focusable one (`tabIndex={-1}`) moves focus into the content,
 * not only the scroll position. `app-theme-layout-contract.test.ts` pins the id
 * and `tabIndex` on the admin, member and finance layouts, and the id alone on
 * the public layout and website chrome, whose `<main>` has no `tabIndex` yet
 * (tracked as a follow-up, Sekreton ALP-910).
 *
 * Server-renderable: no hooks, no client state, and it reads neither the session
 * nor the request, so the cacheable public chrome may use it.
 */
export function SkipToMainLink() {
  return (
    <a
      className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-lg focus:ring-2 focus:ring-ring"
      href="#main-content"
    >
      Skip to main content
    </a>
  );
}
