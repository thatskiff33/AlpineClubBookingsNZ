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
import { buildServerSentryIntegrations } from "@/lib/sentry-server-integrations";

Sentry.init({
  // Sentry 11's dataCollection defaults collect IPs, cookies and bodies; keep v10's.
  ...SENTRY_PRIVACY_INIT_OPTIONS,
  dsn: process.env.SENTRY_DSN || "",

  environment: process.env.NODE_ENV || "development",
  release: getAppVersion(),

  // OBS-10: Performance tracing
  tracesSampleRate: process.env.NODE_ENV === "production" ? 0.2 : 1.0,

  // Tagging only (#5262): no request or process sessions are sent. #4610: the
  // breached-password range request gets no span, breadcrumb or trace headers.
  integrations: buildServerSentryIntegrations,

  // Scrub sensitive data from Sentry payloads
  beforeSend(event) {
    if (!process.env.SENTRY_DSN) return null; // Don't send if no DSN configured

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
  ],
});
redactSentSegmentNames(Sentry.getClient());
