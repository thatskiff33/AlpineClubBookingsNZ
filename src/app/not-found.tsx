import Link from "next/link";
import { buildBookingLoginPath } from "@/lib/auth-redirect";
import { getPublishedPageContentByPath } from "@/lib/page-content-html";
import { buildEmbeddedBody } from "@/lib/page-content-embeds";
import {
  getCachedClubIdentity,
  getCachedWebsiteThemeRenderState,
} from "@/lib/public-layout-config";
import { EmbeddedPageContentParts } from "@/components/website/embedded-page-content-parts";
import { ClubFormatProvider } from "@/components/club-format-provider";
import { clubFormatValues } from "@/lib/club-format-server";
import { NOT_FOUND_FALLBACK_COPY } from "@/lib/not-found-fallback-copy";

/**
 * Must render per-request (issue #2356), for the same reason `/display` must
 * (`src/app/display/page.tsx`): the CSP is nonce-only in production and Next
 * stamps the nonce into its inline bootstrap/RSC scripts only during DYNAMIC
 * rendering, reading it from the request's own CSP header. Without this the
 * `/_not-found` route is prerendered at build time — Next then also copies it
 * to `pages/404.html`, which `base-server` serves for unmatched URLs — and that
 * artefact ships seven inline `<script>` tags with no `nonce`, every one of them
 * blocked by the very policy on the same response.
 *
 * It removes two more defects that lived in the same artefact, both caused by
 * the build-time render having no database and no request:
 *  • the `/404` page-content lookup failed at build and was swallowed
 *    by the surrounding catch (see `loadNotFoundContent()` below), so the
 *    admin-authored `/404` CMS page could not appear in it — the hardcoded
 *    fallback was frozen into the HTML.
 *  • the root layout's `generateMetadata()` fell back to `SAFE_DEFAULT_CONFIG`,
 *    baking the template placeholder ("Example Mountain Club") and
 *    `http://localhost:3000` into that artefact's title and OG tags.
 *
 * Both were confined to the artefact, which is why nobody reported them: the
 * `(website)/[...slug]` CMS catch-all already claimed every human-plausible
 * mistyped or bot-probed URL and rendered this boundary dynamically via
 * `notFound()`, with the real club name and nonced scripts. Only two synthetic
 * shapes (`/_next/data/*` and `/_error`) reached the frozen copy — which is also
 * why the cost of this change is small, since the app was already paying for the
 * dynamic render nearly everywhere.
 * `scripts/ci/check-prerendered-script-nonces.mjs` fails the build if a
 * prerendered route ever ships unnonced inline scripts again.
 */
export const dynamic = "force-dynamic";

function pageSlugFromPath(path: string) {
  return path.replace(/^\//, "") || "home";
}

/**
 * Every read this page needs, or `null` if any of them fails.
 *
 * The whole thing is guarded, not just the page lookup: `buildEmbeddedBody()`
 * resolves gallery/form/calendar embeds and `getCachedClubIdentity()` reads
 * config, so either can throw when the database is unreachable or an embed
 * reference is broken. This is the LAST boundary in the render — a throw here
 * escalates to the nearest error boundary and turns a 404 into a 500, on a URL
 * shape that used to be served from a static file and so could not fail at all
 * (#2356 review). Degrading to the hardcoded fallback below keeps "page not
 * found" available whatever the database is doing.
 *
 * Before setup is complete it reads nothing and returns `null`, so the
 * hard-coded fallback draws (Sekreton ALP-931). An asset-shaped address the
 * setup gate declines to claim (`/API/x.png`) is rendered by the app: the
 * public chrome draws the holding screen in place of the page, but this file
 * still runs, and its output is sent in the response's page data even where
 * it is not drawn. Reading the `/404` page there sent its header text to
 * anonymous visitors of an unopened site. The check reuses the cached read the
 * public chrome and the metadata guard make (`setupInProgressMetadata()`). It
 * fails closed: a failed read reports `isComplete: false` (with `readFailed`),
 * so the fallback draws. A failed read is never cached (Sekreton ALP-933), so
 * on a set-up site a database blip keeps the last good cached setup answer and
 * this check no longer forces the fallback. The `/404` content below is its own
 * uncached read, though, and can still fail on its own and draw the fallback.
 */
async function loadNotFoundContent() {
  try {
    const setup = await getCachedWebsiteThemeRenderState();
    if (!setup.isComplete) return null;

    // Published filter (#2440): an unpublished /404 row (only reachable by a
    // hand-written row — the admin routes refuse to unpublish system pages)
    // degrades to the hardcoded fallback below, same as a missing row.
    const page = await getPublishedPageContentByPath("/404");
    if (!page) return null;

    // The club's format (#3565) is read here, inside the same guard, because
    // an embedded booking-request form below reads `useClubFormat()` in the
    // browser. The explicit provider below is kept because some addresses
    // draw this screen with no chrome around it (the `NotFound` docblock
    // below records which).
    // `cache()` shares the read with `buildEmbeddedBody()`, so it is one read.
    const [embeddedBody, clubIdentity, format] = await Promise.all([
      buildEmbeddedBody(page.contentHtml),
      getCachedClubIdentity(),
      clubFormatValues(),
    ]);

    return { page, embeddedBody, clubIdentity, format };
  } catch {
    return null;
  }
}

/**
 * Draws no `<main>` of its own, on purpose (Sekreton ALP-914). For an address
 * the website group serves, the production build (the default bundler,
 * Turbopack, on Next 16.5.0) draws this screen as that group's not-found
 * fallback, INSIDE the group layout's `<main id="main-content">`, with the
 * site header and footer around it: wrapping it in another would nest two
 * main landmarks. That placement is the bundler's, not a documented rule, so
 * `e2e/unmatched-url-status.spec.ts` counts the one `<main>`, and checks the
 * header and footer, in a browser and fails if a build ever draws this screen
 * outside the layout. The served HTML cannot show it: that response is an empty shell,
 * and the browser draws the screen from the page data sent with it.
 *
 * Five more 404 addresses, left alone on purpose (Sekreton ALP-929). Seen on
 * a set-up site in Sekreton ALP-915's probe (CI run 49666350970 at
 * 63a88de2fc); why the first three lose the site chrome is not established.
 * `/_error`, `/_not-found` and `/_next/data/x/index.json` answer 404 and the
 * browser draws this screen with no `<main>` and no site header or footer.
 * No route group serves them and a visitor does not reach them by following
 * a link, so `e2e/unmatched-url-status.spec.ts` pins only their status and
 * heading. `/API/x.png` answered 404 with the `__next_error__` shell, and
 * the browser DOM had no 404 text, `<main>`, header or footer. The CMS
 * catch-all answers it from the page store, and it is outside the fixed-nonce
 * set (`isFixedNonceWebsitePath()` in `src/lib/public-website-paths.ts`), so
 * the empty page is consistent with the accepted #2570 residual (see the
 * `proxy()` comment in `src/proxy.ts`), but that was not separately measured
 * for this address: the probe logged no nonce comparison and no CSP console
 * error. Comparing the HTML nonce with the policy nonce on a first and a
 * second response, or capturing a CSP error in the browser console, would
 * settle it. The same page also failed axe's `html-has-lang` rule
 * (`<html id="__next_error__">` has no `lang`; recorded in revert commit
 * f7c1374774), so a browser test of this address would meet that violation.
 * `e2e/asset-url-404.spec.ts` pins its status and served HTML, never what the
 * browser draws. `POST /definitely-missing` answers 404 with no `<main` in the
 * served HTML, which the paragraph above says cannot show placement, and a
 * person never posts to a missing page from a browser, so it is not tested.
 * The probe fetched each address with `page.request.get` before `page.goto`,
 * on one server across three runs, so its browser got at least the second
 * response, which for `/API/x.png` is the stored one (the first request
 * generates, the second is served from the store: the "out-of-territory 404
 * cache headers" case in `e2e/static-cms-pages.spec.ts`).
 */
export default async function NotFound() {
  const content = await loadNotFoundContent();

  if (content) {
    const { page, embeddedBody, clubIdentity, format } = content;
    const headerHtml = { __html: page.headerText };
    const pageSlug = pageSlugFromPath(page.path);

    return (
      <>
        <section
          className="dynamic-header bg-gradient-to-br from-brand-charcoal to-brand-deep py-16 text-brand-snow sm:py-20"
          data-page-slug={pageSlug}
        >
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            {page.caption && (
              <span className="website-eyebrow mb-4">{page.caption}</span>
            )}
            <h1 className="font-heading text-4xl font-bold tracking-tight sm:text-5xl">
              {page.title}
            </h1>
            {page.headerText && (
              <div
                className="mt-4 max-w-2xl text-lg text-brand-snow/80"
                dangerouslySetInnerHTML={headerHtml}
              />
            )}
          </div>
        </section>

        <section
          className="dynamic-body bg-brand-snow py-16 sm:py-20"
          data-page-slug={pageSlug}
        >
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            {embeddedBody.length > 0 ? (
              <ClubFormatProvider
                currencyCode={format.currencyCode}
                locale={format.locale}
              >
                <div className="text-base leading-7 text-brand-deep/85 [&_a]:text-brand-charcoal [&_a]:underline [&_h1]:font-heading [&_h1]:text-3xl [&_h1]:font-bold [&_h2]:font-heading [&_h2]:text-2xl [&_h2]:font-semibold [&_h3]:font-heading [&_h3]:text-xl [&_h3]:font-semibold [&_li]:ml-6 [&_li]:list-disc [&_ol_li]:list-decimal [&_p]:mb-4">
                  <EmbeddedPageContentParts
                    parts={embeddedBody}
                    pageSlug={pageSlug}
                    keyPrefix="not-found"
                    clubIdentity={clubIdentity}
                  />
                </div>
              </ClubFormatProvider>
            ) : null}
            <div className="mt-8 flex flex-col gap-3 sm:flex-row">
              <Link
                href="/"
                className="inline-flex items-center justify-center rounded-lg bg-brand-charcoal px-6 py-3 text-sm font-medium text-white transition-colors hover:bg-brand-deep"
              >
                Go Home
              </Link>
              <Link
                href={buildBookingLoginPath()}
                className="inline-flex items-center justify-center rounded-lg border border-brand-ridge/40 px-6 py-3 text-sm font-medium text-brand-charcoal transition-colors hover:bg-brand-mist"
              >
                Book a Stay
              </Link>
            </div>
          </div>
        </section>
      </>
    );
  }

  // Fallback when the /404 page content record doesn't exist yet.
  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50">
      <div className="mx-auto max-w-md px-4 text-center">
        <h1 className="mb-4 text-6xl font-bold text-gray-900">
          {NOT_FOUND_FALLBACK_COPY.code}
        </h1>
        <h2 className="mb-4 text-2xl font-semibold text-gray-700">
          {NOT_FOUND_FALLBACK_COPY.heading}
        </h2>
        <p className="mb-8 text-gray-500">{NOT_FOUND_FALLBACK_COPY.body}</p>
        <div className="flex flex-col justify-center gap-3 sm:flex-row">
          <Link
            href="/"
            className="inline-flex items-center justify-center rounded-lg bg-gray-900 px-6 py-3 text-white transition-colors hover:bg-gray-800"
          >
            Go Home
          </Link>
          <Link
            href={buildBookingLoginPath()}
            className="inline-flex items-center justify-center rounded-lg border border-gray-300 px-6 py-3 text-gray-700 transition-colors hover:bg-gray-100"
          >
            Book a Stay
          </Link>
        </div>
      </div>
    </div>
  );
}
