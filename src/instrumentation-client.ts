import { initializeBrowserSentry } from "@/lib/observability/browser-sentry-client";
import * as Sentry from "@sentry/nextjs";
import { getAppVersion } from "@/lib/app-version";
import { redactSensitiveQueryParams } from "@/lib/redact-sensitive-json";
import {
  dropBreachedPasswordRangeBreadcrumb,
  redactSentSegmentNames,
  redactTokensInHeaders,
  redactTokensInJson,
  redactTokensInQuery,
  redactTokensInText,
  scrubBreachedPasswordRangeDeep,
  SENTRY_PRIVACY_INIT_OPTIONS,
} from "@/lib/sentry-privacy-options";

/** Sentry's name for its per-page-load session tracking (@sentry/browser). */
const BROWSER_SESSION_INTEGRATION = "BrowserSession";

void initializeBrowserSentry(dsn => {
  Sentry.init({
    // Sentry 11's dataCollection defaults collect IPs, cookies and bodies; keep v10's.
    ...SENTRY_PRIVACY_INIT_OPTIONS,
    dsn,

    environment: process.env.NODE_ENV || "development",
    // Stamped at build time like the server's (#5262); public, never a secret.
    release: getAppVersion(),

    // Performance tracing
    tracesSampleRate: process.env.NODE_ENV === "production" ? 0.2 : 1.0,

    // Replay is started only by SentryReplayPolicy after a club setting opts in.
    // No error-triggered recording or buffering before that decision.
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,

    // Tagging only (#5262): with a release set, the default BrowserSession
    // integration would send a session ping on every page load, so it is
    // dropped. Our breadcrumbs integration replaces the default one by name.
    integrations: defaults => [
      ...defaults.filter(
        integration =>
          integration.name !== BROWSER_SESSION_INTEGRATION &&
          integration.name !== "Breadcrumbs"
      ),
      // Console breadcrumbs come from Sentry's default consoleIntegration since
      // v11, which removed this option (MIGRATION.md, @sentry/browser).
      Sentry.breadcrumbsIntegration({
        dom: true,
        fetch: true,
        history: true,
      }),
    ],

    // Scrub sensitive data from Sentry payloads
    beforeSend(event) {
      if (event.message) {
        event.message = redactTokensInText(event.message);
      }

      // #5954: often `METHOD <raw path>`, and a path can hold a live token.
      if (event.transaction) {
        event.transaction = redactTokensInText(event.transaction);
      }

      if (event.request?.url) {
        event.request.url = redactTokensInText(event.request.url);
      }

      if (event.request?.query_string) {
        event.request.query_string = redactTokensInQuery(
          redactSensitiveQueryParams(event.request.query_string)
        ) as typeof event.request.query_string;
      }

      // #5954: the address of the page before, among them.
      if (event.request?.headers) {
        event.request.headers = redactTokensInHeaders(event.request.headers);
      }

      if (event.request?.data) {
        event.request.data = redactTokensInJson(event.request.data);
      }

      if (event.extra) {
        event.extra = redactTokensInJson(event.extra) as typeof event.extra;
      }

      if (event.breadcrumbs) {
        event.breadcrumbs = redactTokensInJson(
          event.breadcrumbs
        ) as typeof event.breadcrumbs;
      }

      if (event.exception?.values) {
        event.exception.values = redactTokensInJson(
          event.exception.values
        ) as typeof event.exception.values;
      }

      // #4610: no event carries the breached-password range prefix; one the
      // scrub cannot vouch for comes back null and is dropped.
      return scrubBreachedPasswordRangeDeep(event);
    },

    beforeBreadcrumb(breadcrumb) {
      // #4610: a fetch breadcrumb to the breached-password range is dropped.
      const kept = dropBreachedPasswordRangeBreadcrumb(breadcrumb);
      return kept && (redactTokensInJson(kept) as typeof breadcrumb);
    },

    // Filter out noisy errors. `ignoreErrors` string patterns are SUBSTRING
    // matches against the event message, so these match the digest Next puts in
    // the thrown Error's message. `notFound()` throws
    // `NEXT_HTTP_ERROR_FALLBACK;404` (`HTTP_ERROR_FALLBACK_ERROR_CODE` in
    // `next/dist/client/components/http-access-fallback/http-access-fallback`),
    // NOT the pre-15 `NEXT_NOT_FOUND`; the prefix alone also covers `forbidden()`
    // /`unauthorized()` (`;403`/`;401`).
    ignoreErrors: [
      "NEXT_HTTP_ERROR_FALLBACK",
      "NEXT_REDIRECT",
      "ResizeObserver loop",
      "Network request failed",
    ],
  });
  redactSentSegmentNames(Sentry.getClient());
});

// Instrument Next.js router transitions for performance tracing
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
