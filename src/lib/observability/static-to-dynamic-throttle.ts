/**
 * Reporting throttle for the error a failed theme read produces on the ISR
 * catch-all, `(website)/[...slug]` (Sekreton ALP-935). How Next handles that
 * render is stated once, in docs/SECURITY-ATTACK-SURFACE.md (Pre-Setup Gate).
 *
 * Pure and edge-safe (no imports), so `src/instrumentation.ts` can use it on
 * both runtimes and `src/app/error.tsx` can share the digest. State is per
 * process, which is the granularity Next's hook runs at.
 */

const WINDOW_MS = 10 * 60 * 1000;

/**
 * The digest Next gives a dynamic-usage throw such as `connection()` in a
 * static render: `DYNAMIC_ERROR_CODE` in
 * `next/dist/client/components/hooks-server-context.js:23` (next@16.5.0). In a
 * production build the message is Next's generic "An error occurred in the
 * Server Components render…", so the digest is the only stable identity.
 */
export const DYNAMIC_SERVER_USAGE_DIGEST = "DYNAMIC_SERVER_USAGE";

/** Whether `error` carries Next's dynamic-server-usage digest. */
export function isDynamicServerUsageError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { digest?: unknown }).digest === DYNAMIC_SERVER_USAGE_DIGEST
  );
}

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
 * monotonic millisecond clock (the hook passes `performance.now()`).
 * Throttled events that ARE sent carry `suppressedSinceLast` (0 for the first); every other
 * event is `{ report: true }` and leaves the throttle untouched.
 */
export function shouldReportRequestError(
  error: unknown,
  routePath: string,
  now: number,
): RequestErrorReportDecision {
  if (!isDynamicServerUsageError(error) || !isCatchAllRoute(routePath)) {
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
