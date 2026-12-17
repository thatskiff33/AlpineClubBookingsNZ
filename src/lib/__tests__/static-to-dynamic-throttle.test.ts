import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reporting throttle for a failed theme read on the ISR catch-all
 * (Sekreton ALP-935; mechanism in docs/SECURITY-ATTACK-SURFACE.md, Pre-Setup
 * Gate). Fixtures use the shape `onRequestError` receives in production: the
 * generic message, digest `DYNAMIC_SERVER_USAGE`, routePath
 * `/(website)/[...slug]/page`.
 */

const TEN_MINUTES_MS = 10 * 60 * 1000;
const T0 = Date.parse("2026-07-01T00:00:00.000Z");

// Next's production message: the original is replaced, the digest is kept.
const GENERIC_MESSAGE =
  "An error occurred in the Server Components render. The specific message is omitted in production builds to avoid leaking sensitive details. A digest property is included on this error instance which may provide additional details about the nature of the error.";

function renderError(digest = "DYNAMIC_SERVER_USAGE") {
  return Object.assign(new Error(GENERIC_MESSAGE), { digest });
}

// Each case starts with a fresh per-process counter.
async function loadThrottle() {
  vi.resetModules();
  const { shouldReportRequestError } = await import(
    "@/lib/observability/static-to-dynamic-throttle"
  );
  return shouldReportRequestError;
}

const CATCH_ALL = "/(website)/[...slug]/page";

describe("Next's dynamic-server-usage digest, as the throttle matches it", () => {
  // The cases below build the digest by hand, so on their own they would agree
  // with the throttle whatever Next used. This compares with Next's installed
  // constant, so an upgrade that renames it fails here instead of silently
  // switching the throttle off.
  it("equals Next's DYNAMIC_ERROR_CODE", async () => {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const { DynamicServerError } = require(
      "next/dist/client/components/hooks-server-context.js",
    ) as { DynamicServerError: new (description: string) => { digest: string } };
    const { DYNAMIC_SERVER_USAGE_DIGEST } = await import(
      "@/lib/observability/static-to-dynamic-throttle"
    );
    expect(new DynamicServerError("connection").digest).toBe(DYNAMIC_SERVER_USAGE_DIGEST);
  });
});

describe("shouldReportRequestError", () => {
  let shouldReportRequestError: Awaited<ReturnType<typeof loadThrottle>>;

  beforeEach(async () => {
    shouldReportRequestError = await loadThrottle();
  });

  it("sends the first event, suppresses repeats for ten minutes, then sends one with the count", () => {
    const error = renderError();

    expect(shouldReportRequestError(error, CATCH_ALL, T0)).toEqual({
      report: true,
      suppressedSinceLast: 0,
    });
    // Every unclaimed address on the route is the same event class.
    expect(
      shouldReportRequestError(renderError(), CATCH_ALL, T0 + 1_000),
    ).toEqual({ report: false });
    expect(
      shouldReportRequestError(error, CATCH_ALL, T0 + TEN_MINUTES_MS - 1),
    ).toEqual({ report: false });
    expect(shouldReportRequestError(error, CATCH_ALL, T0 + TEN_MINUTES_MS)).toEqual({
      report: true,
      suppressedSinceLast: 2,
    });
    // The window restarts from the event just sent, with the count cleared.
    expect(
      shouldReportRequestError(error, CATCH_ALL, T0 + TEN_MINUTES_MS + 1),
    ).toEqual({ report: false });
    expect(
      shouldReportRequestError(error, CATCH_ALL, T0 + 2 * TEN_MINUTES_MS),
    ).toEqual({ report: true, suppressedSinceLast: 1 });
  });

  it.each([
    "/(website)/[...slug]/page",
    "/(website)/[...slug]",
    "/[...slug]/page",
    "/[...slug]",
  ])("throttles the catch-all under routePath form %s", (routePath) => {
    const error = renderError();
    expect(shouldReportRequestError(error, routePath, T0).report).toBe(true);
    expect(shouldReportRequestError(error, routePath, T0 + 1).report).toBe(false);
  });

  it("always sends the same digest on another route", () => {
    const error = renderError();
    const contact = "/(website)/contact/page";
    expect(shouldReportRequestError(error, contact, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(error, contact, T0 + 1)).toEqual({ report: true });
  });

  it("always sends another digest on the catch-all", () => {
    const error = renderError("1234567890");
    expect(shouldReportRequestError(error, CATCH_ALL, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(error, CATCH_ALL, T0 + 1)).toEqual({ report: true });
  });

  it("always sends any other error on the catch-all, and does not consume the window", () => {
    const other = new Error("Prisma: connection refused");
    // Even with the same generic message: only the digest identifies the class.
    const undigested = new Error(GENERIC_MESSAGE);
    expect(shouldReportRequestError(undigested, CATCH_ALL, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(other, CATCH_ALL, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(other, CATCH_ALL, T0 + 1)).toEqual({ report: true });
    expect(shouldReportRequestError("not an error", CATCH_ALL, T0 + 2)).toEqual({
      report: true,
    });
    // The throttled class still gets its first event through.
    expect(
      shouldReportRequestError(renderError(), CATCH_ALL, T0 + 3),
    ).toEqual({ report: true, suppressedSinceLast: 0 });
  });

  it("does not match a route that only resembles the catch-all", () => {
    const error = renderError();
    const lookalike = "/(website)/blog/[...slug]/page";
    expect(shouldReportRequestError(error, lookalike, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(error, lookalike, T0 + 1)).toEqual({ report: true });
  });
});
