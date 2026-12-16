import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The reporting throttle for the one error a failed theme read now produces on
 * the ISR catch-all (Sekreton ALP-935).
 *
 * `WebsiteChrome` calls `connection()` on a failed theme read, so every such
 * render of `(website)/[...slug]` throws Next's "Page changed from static to
 * dynamic" error and answers 500. During a database outage that is one error
 * per request, which would flood Sentry. The throttle keeps the first event,
 * suppresses repeats of that exact class for ten minutes, then sends one
 * carrying the count. Anything else, including the same error on another
 * route or with another reason, must still be reported every time.
 *
 * The message is built from Next 16.5's own strings
 * (`build/templates/app-page-runtime.js` plus the `connection` reason from
 * `server/app-render/dynamic-rendering.js`), so a Next upgrade that changes
 * them fails here rather than silently un-throttling.
 */

const TEN_MINUTES_MS = 10 * 60 * 1000;
const T0 = Date.parse("2026-07-01T00:00:00.000Z");

function staticToDynamicError(pathname: string, reason = "connection") {
  return new Error(
    `Page changed from static to dynamic at runtime ${pathname}, reason: ${reason}` +
      "\nsee more here https://nextjs.org/docs/messages/app-static-to-dynamic-error",
  );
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

describe("Next's static-to-dynamic message, as the throttle matches it", () => {
  // The cases below build the message by hand, so on their own they would
  // agree with the throttle's pattern whatever Next said. This reads Next's
  // installed source, so an upgrade that rewords it fails here instead of
  // silently switching the throttle off.
  it("is still built from the pieces the throttle expects", async () => {
    const { readFileSync } = await import("node:fs");
    const { createRequire } = await import("node:module");
    const resolve = createRequire(import.meta.url).resolve;
    const runtime = readFileSync(
      resolve("next/dist/build/templates/app-page-runtime.js"),
      "utf-8",
    );
    const connection = readFileSync(
      resolve("next/dist/server/request/connection.js"),
      "utf-8",
    );

    expect(runtime).toContain(
      "`Page changed from static to dynamic at runtime ${resolvedPathname}${",
    );
    expect(runtime).toContain("`, reason: ${staticBailoutInfo.description}`");
    expect(runtime).toContain(
      "`\\nsee more here https://nextjs.org/docs/messages/app-static-to-dynamic-error`",
    );
    expect(connection).toContain("throwToInterruptStaticGeneration)('connection'");
  });
});

describe("shouldReportRequestError", () => {
  let shouldReportRequestError: Awaited<ReturnType<typeof loadThrottle>>;

  beforeEach(async () => {
    shouldReportRequestError = await loadThrottle();
  });

  it("sends the first event, suppresses repeats for ten minutes, then sends one with the count", () => {
    const error = staticToDynamicError("/API/x.png");

    expect(shouldReportRequestError(error, CATCH_ALL, T0)).toEqual({
      report: true,
      suppressedSinceLast: 0,
    });
    // Another unclaimed address on the same route is the same event class.
    expect(
      shouldReportRequestError(staticToDynamicError("/API/y.png"), CATCH_ALL, T0 + 1_000),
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
    const error = staticToDynamicError("/API/x.png");
    expect(shouldReportRequestError(error, routePath, T0).report).toBe(true);
    expect(shouldReportRequestError(error, routePath, T0 + 1).report).toBe(false);
  });

  it("always sends the same message on another route", () => {
    const error = staticToDynamicError("/contact");
    const contact = "/(website)/contact/page";
    expect(shouldReportRequestError(error, contact, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(error, contact, T0 + 1)).toEqual({ report: true });
  });

  it("always sends the same error class with another reason on the catch-all", () => {
    const error = staticToDynamicError("/about", "headers");
    expect(shouldReportRequestError(error, CATCH_ALL, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(error, CATCH_ALL, T0 + 1)).toEqual({ report: true });
  });

  it("always sends any other error on the catch-all, and does not consume the window", () => {
    const other = new Error("Prisma: connection refused");
    expect(shouldReportRequestError(other, CATCH_ALL, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(other, CATCH_ALL, T0 + 1)).toEqual({ report: true });
    expect(shouldReportRequestError("not an error", CATCH_ALL, T0 + 2)).toEqual({
      report: true,
    });
    // The throttled class still gets its first event through.
    expect(
      shouldReportRequestError(staticToDynamicError("/API/x.png"), CATCH_ALL, T0 + 3),
    ).toEqual({ report: true, suppressedSinceLast: 0 });
  });

  it("does not match a route that only resembles the catch-all", () => {
    const error = staticToDynamicError("/blog/x");
    const lookalike = "/(website)/blog/[...slug]/page";
    expect(shouldReportRequestError(error, lookalike, T0)).toEqual({ report: true });
    expect(shouldReportRequestError(error, lookalike, T0 + 1)).toEqual({ report: true });
  });
});
