import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * `INV-AUTH-017`: what the INSTALLED Sentry SDK sends for a page load whose
 * address holds an emailed link's token (#5954).
 *
 * The shared `beforeSendSpan` is not the last writer. When a trace is flushed,
 * the SDK copies the root span's current name onto the spans it captured
 * earlier and into the envelope's header, and Next's error page renames the
 * root to `METHOD <raw address>` as it ends. So this reads the envelopes, not the scrub's answer: the real
 * `sentry.server.config.ts` runs on the real SDK, and only the transport is
 * replaced, as in `sentry-server-session-canary.test.ts`.
 */

const sent = vi.hoisted(() => ({ envelopes: [] as string[] }));

vi.mock("@sentry/nextjs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@sentry/nextjs");
  const init: typeof actual.init = (options) =>
    actual.init({
      ...options,
      transport: () => ({
        send: async (envelope: unknown) => {
          sent.envelopes.push(JSON.stringify(envelope));
          return {};
        },
        flush: async () => true,
      }),
    });
  return { ...actual, init };
});

const TOKEN = "a1b2c3d4".repeat(8);

let Sentry: typeof import("@sentry/nextjs");

/** Next's spans for one page load that its error page answered. */
async function loadThroughErrorPage(target: string) {
  sent.envelopes.length = 0;
  Sentry.startSpan(
    {
      name: "GET",
      forceTransaction: true,
      attributes: {
        "next.span_type": "BaseServer.handleRequest",
        "http.method": "GET",
        "http.target": target,
      },
    },
    () => {
      // Captured while the root is still called `GET`.
      Sentry.startSpan({ name: "resolve page components" }, () => undefined);
      Sentry.startSpan({ name: "render", attributes: { "next.route": "/_error" } }, () => undefined);
    },
  );
  expect(await Sentry.flush(10_000)).toBe(true);
  return sent.envelopes.join("\n");
}

describe("no sent span carries an emailed link's token (INV-AUTH-017)", () => {
  beforeAll(async () => {
    // Never contacted: `.invalid` cannot resolve, and the transport above is in memory.
    vi.stubEnv("SENTRY_DSN", "https://public@sentry.invalid/1");
    // Would make the SDK skip `beforeSendSpan`, if the shared options let it.
    vi.stubEnv("SENTRY_TRACE_LIFECYCLE", "static");
    await import("../../../sentry.server.config");
    Sentry = await import("@sentry/nextjs");
  });

  afterAll(async () => {
    await Sentry?.close(2_000);
    vi.unstubAllEnvs();
  });

  // An ordinary address passes untouched, which also shows that the SDK still
  // makes both late writes: the child was captured under `GET`.
  it("the SDK still writes the root's last name on earlier spans and the header", async () => {
    const text = await loadThroughErrorPage("/bookings?from=2026-07-01");
    expect(text).toMatch(
      /"resolve page components"[^\n]*?"sentry\.segment\.name":\{"value":"GET \/bookings\?from=2026-07-01"/,
    );
    expect(text).toContain('"transaction":"GET /bookings?from=2026-07-01"');
  });

  it.each([
    `/verify-email?token=${TOKEN}`,
    `/verify-email?token=${TOKEN}&x=[1]`,
    `/login/magic?token=${TOKEN}`,
    `/booking-requests/verify/${TOKEN}`,
  ])("%s", async (target) => {
    const text = await loadThroughErrorPage(target);
    expect(text).toContain("resolve page components");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(TOKEN);
  });
});
