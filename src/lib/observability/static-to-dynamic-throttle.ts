/**
 * Reporting throttle for ONE error class (Sekreton ALP-935): Next's "Page
 * changed from static to dynamic at runtime …, reason: connection" on the ISR
 * catch-all, `(website)/[...slug]`.
 *
 * `WebsiteChrome` calls `connection()` when the theme read fails, so a render
 * that drew the real chrome is never stored in Next's full route cache. On the
 * catch-all, which is the only full-route-cached route under the chrome, Next
 * answers that by throwing this error and serving its static 500 shell. During
 * a database outage that is one identical error per request, so `onRequestError`
 * reports the first, suppresses repeats for ten minutes, then reports one
 * carrying the suppressed count. Every other error, and this error on any other
 * route or for any other reason, is reported as before; Next's own stdout log
 * and the 500 response are not affected at all.
 *
 * Pure and edge-safe: no imports, so `src/instrumentation.ts` can use it on
 * both runtimes. The state is per process, which is the granularity Next's
 * hook runs at.
 */

const WINDOW_MS = 10 * 60 * 1000;

// Next 16.5's message, `build/templates/app-page-runtime.js`, with the
// `connection` reason from `server/app-render/dynamic-rendering.js`. Any
// pathname: every unclaimed address on the catch-all is the same event.
const CONNECTION_BAILOUT_MESSAGE =
  /^Page changed from static to dynamic at runtime [^\n]+, reason: connection\nsee more here https:\/\/nextjs\.org\/docs\/messages\/app-static-to-dynamic-error$/;

/**
 * Whether `routePath` is the catch-all. Next passes the page's definition path,
 * which under webpack is `/(website)/[...slug]/page`; Turbopack fills it in
 * from Rust, so the form is not pinned from JS source. Route-group segments
 * and a trailing `/page` are stripped, and what is left must be exactly
 * `/[...slug]`.
 */
function isCatchAllRoute(routePath: string): boolean {
  const normalised = routePath
    .split("/")
    .filter((segment) => !/^\(.*\)$/.test(segment))
    .join("/")
    .replace(/\/page$/, "");
  return normalised === "/[...slug]";
}

export type RequestErrorReportDecision =
  | { report: true; suppressedSinceLast?: number }
  | { report: false };

let lastReportedAt: number | null = null;
let suppressedSinceLast = 0;

/**
 * Decide whether `onRequestError` should send this event. `now` is any
 * monotonic millisecond clock (the hook passes `performance.now()`). Throttled events
 * that ARE sent carry `suppressedSinceLast` (0 for the first); every other
 * event is `{ report: true }` and leaves the throttle untouched.
 */
export function shouldReportRequestError(
  error: unknown,
  routePath: string,
  now: number,
): RequestErrorReportDecision {
  if (
    !(error instanceof Error) ||
    !CONNECTION_BAILOUT_MESSAGE.test(error.message) ||
    !isCatchAllRoute(routePath)
  ) {
    return { report: true };
  }

  if (lastReportedAt !== null && now - lastReportedAt < WINDOW_MS) {
    suppressedSinceLast += 1;
    return { report: false };
  }

  const suppressed = suppressedSinceLast;
  lastReportedAt = now;
  suppressedSinceLast = 0;
  return { report: true, suppressedSinceLast: suppressed };
}
